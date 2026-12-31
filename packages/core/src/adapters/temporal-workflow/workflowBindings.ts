import { CancellationScope, proxyActivities, workflowInfo, type ActivityOptions } from '@temporalio/workflow';
import { ORCHESTRATOR_QUEUE } from '../../domain/shared/constants';
import type { CodeAgentResult } from '../../domain/shared/coderResult';
import { runCodeAgentWorkflow } from './codeAgentEntry';
import { waitRuntime } from './temporalRuntime';
import { runDelegationWorkflow, type InvokeTargetFn } from './delegationEntry';
import { userQuotaWorkflow } from './userQuotaEntry';
import type {
  DelegationFinalResult,
  DelegationWorkflowInput,
  UserQuotaState,
  UserQuotaWorkflowInput,
} from '../../domain/delegation/types';
import type { OrchestratorActivities } from '../../usecases/ports/orchestratorActivities';
import type { SandboxProvider } from '../../usecases/ports/sandboxProvider';

export type { CodeAgentResult, DelegationFinalResult, DelegationWorkflowInput, UserQuotaState, UserQuotaWorkflowInput };
export {
  addStep,
  appendMessage,
  approveStep,
  cancelQuotaRequest,
  delegationStatus,
  humanAnswer,
  pendingQuestion,
  pendingReauth,
  quotaSlotGranted,
  quotaState,
  reauth,
  releaseQuotaSlot,
  requestQuotaSlot,
  stopDelegation,
  stopRun,
} from './messages';
export { userQuotaWorkflow };

type Duration = ActivityOptions['startToCloseTimeout'];

export type SandboxProviderFactory = (deps: {
  discoverSandboxes: () => Promise<string[]>;
}) => SandboxProvider;

/**
 * Creates a Temporal workflow function wired to the orchestrator activities
 * and the supplied `SandboxProvider` factory.
 */
export function createCodeAgentWorkflow(createProvider: SandboxProviderFactory) {
  const orchestrator = orchestratorProxy('30 seconds', 3);
  const { pushAndOpenPR, countAgentRevisions, branchLinks } = orchestratorProxy('5 minutes', 2);
  const { proposeRepoMemory } = orchestratorProxy('3 minutes', 2);

  return async function codeAgentWorkflow(...args: unknown[]): Promise<CodeAgentResult> {
    return runCodeAgentWorkflow(args, {
      orchestrator,
      git: { pushAndOpenPR, countAgentRevisions, branchLinks, proposeRepoMemory },
      sandboxProvider: createProvider({ discoverSandboxes: () => orchestrator.discoverSandboxes() }),
      workflowInfo,
      nonCancellable: fn => CancellationScope.nonCancellable(fn),
      runtime: waitRuntime,
    });
  };
}

/**
 * Creates a Temporal delegation workflow function wired to the orchestrator
 * activities, sandbox provider, and `invokeTarget` child-workflow runner.
 */
export function createDelegationWorkflow(
  createProvider: SandboxProviderFactory,
  { invokeTarget }: { invokeTarget?: InvokeTargetFn } = {},
) {
  const orchestrator = orchestratorProxy('30 seconds', 3);
  const { pushAndOpenPR } = orchestratorProxy('5 minutes', 2);

  return async function delegationWorkflow(input: DelegationWorkflowInput): Promise<DelegationFinalResult> {
    return runDelegationWorkflow(input, {
      orchestrator,
      git: { pushAndOpenPR },
      sandboxProvider: createProvider({ discoverSandboxes: () => orchestrator.discoverSandboxes() }),
      invokeTarget,
    });
  };
}

function orchestratorProxy(startToCloseTimeout: Duration, maximumAttempts: number): OrchestratorActivities {
  return proxyActivities<OrchestratorActivities>({
    taskQueue: ORCHESTRATOR_QUEUE,
    startToCloseTimeout,
    retry: { maximumAttempts },
  });
}
