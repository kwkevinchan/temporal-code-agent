import {
  ApplicationFailure,
  CancellationScope,
  ChildWorkflowCancellationType,
  executeChild,
  isCancellation,
  log,
  patched,
  type setHandler,
  sleep,
  workflowInfo,
} from '@temporalio/workflow';
import { resolveContractOperation, validateJsonSchema } from '../../domain/contracts/contractValidator';
import type { DelegationFinalResult, DelegationTarget, DelegationWorkflowInput } from '../../domain/delegation/types';
import { ORCHESTRATOR_QUEUE } from '../../domain/shared/constants';
import { isRecord } from '../../domain/shared/record';
import type { DelegationDeps, DelegationOrchestratorDeps, InvokeTargetFn } from '../../usecases/delegation/delegationRun';
import { runDelegation } from '../../usecases/delegation/runDelegation';
import type { WaitLog } from '../../usecases/ports/workflowRuntime';
import { bindSetHandler, conditionMet, StepScope, toTemporalFailure } from './temporalRuntime';

export type { DelegationOrchestratorDeps, InvokeTargetFn };

export type DelegationWorkflowDeps = Omit<DelegationDeps, 'invokeTarget'> & {
  invokeTarget?: InvokeTargetFn;
  workflowInfo?: () => { workflowId: string; runId: string; taskQueue?: string };
  patched?: (id: string) => boolean;
  nonCancellable?: <T>(fn: () => Promise<T>) => Promise<T>;
  setHandler?: typeof setHandler;
  condition?: (fn: () => boolean, timeoutMs?: number) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: WaitLog;
};

/** Runs the target as a child workflow and checks its input and output against the frozen contract. */
export function createChildWorkflowInvokeTarget(): InvokeTargetFn {
  return async (target, input, { workflowId }) => {
    checkContract(target, 'input', input);
    const result = await executeChild(target.workflowType, {
      taskQueue: target.taskQueue,
      workflowId,
      args: [input],
      cancellationType: ChildWorkflowCancellationType.WAIT_CANCELLATION_COMPLETED,
    });
    checkContract(target, 'output', withoutHandoff(result));
    return result;
  };
}

/** A frozen contract does not list what a child in the sandbox of the chain hands only to the delegation. */
function withoutHandoff(result: unknown): unknown {
  if (!isRecord(result)) return result;
  const { pushedPatchSha256: _handoff, ...output } = result;
  return output;
}

function checkContract({ contract, entityRef, operation }: DelegationTarget, side: 'input' | 'output', value: unknown): void {
  if (!contract) return;
  const { name, inputSchema, outputSchema } = resolveContractOperation(contract, operation);
  const schema = side === 'input' ? inputSchema : outputSchema;
  if (!schema) return;
  const checked = validateJsonSchema(schema, value);
  if (!checked.valid) {
    throw ApplicationFailure.nonRetryable(
      `contract ${side} validation failed for ${entityRef} (${name}): ${checked.errors.join('; ')}`,
      'ContractValidationError',
    );
  }
}

/**
 * Kept out of the workflows entrypoint so the Temporal worker only registers
 * `delegationWorkflow` as a workflow type.
 */
export async function runDelegationWorkflow(
  input: DelegationWorkflowInput,
  deps: DelegationWorkflowDeps,
): Promise<DelegationFinalResult> {
  const { orchestrator, git, sandboxProvider, invokeTarget = createChildWorkflowInvokeTarget() } = deps;
  const { workflowId, runId, taskQueue = ORCHESTRATOR_QUEUE } = (deps.workflowInfo ?? workflowInfo)();
  try {
    return await runDelegation(
      input,
      { orchestrator, git, sandboxProvider, invokeTarget },
      {
        patched: deps.patched ?? patched,
        setHandler: bindSetHandler(deps.setHandler),
        condition: deps.condition ?? conditionMet,
        sleep: deps.sleep ?? (ms => sleep(ms)),
        now: deps.now ?? (() => Date.now()),
        log: deps.log ?? log,
        createScope: () => new StepScope(),
        nonCancellable: deps.nonCancellable ?? (fn => CancellationScope.nonCancellable(fn)),
        isCancellation,
      },
      { workflowId, runId, taskQueue },
    );
  } catch (error) {
    throw toTemporalFailure(error);
  }
}
