import { CancellationScope, proxyActivities, workflowInfo } from '@temporalio/workflow';
import { ORCHESTRATOR_QUEUE } from './domain/shared/constants';
import type { CodeAgentResult } from './domain/shared/coderResult';
import { runCodeAgentWorkflow } from './adapters/temporal-workflow/codeAgentEntry';
import { waitRuntime } from './adapters/temporal-workflow/workflowBindings';
import { runDelegationWorkflow, type InvokeTargetFn } from './adapters/temporal-workflow/delegationEntry';
import { userQuotaWorkflow } from './adapters/temporal-workflow/userQuotaEntry';
import type {
  DelegationFinalResult,
  DelegationWorkflowInput,
  UserQuotaState,
  UserQuotaWorkflowInput,
} from './domain/delegation/types';
import type { OrchestratorActivities } from './usecases/ports/orchestratorActivities';
import type { SandboxProvider } from './usecases/ports/sandboxProvider';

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
} from './adapters/temporal-workflow/messages';
export { userQuotaWorkflow };

export type SandboxProviderFactory = (deps: {
  discoverSandboxes: () => Promise<string[]>;
}) => SandboxProvider;

/**
 * Creates a Temporal workflow function wired to the orchestrator activities
 * and the supplied `SandboxProvider` factory.
 */
export function createCodeAgentWorkflow(createProvider: SandboxProviderFactory) {
  const orchestrator = proxyActivities<OrchestratorActivities>({
    taskQueue: ORCHESTRATOR_QUEUE,
    startToCloseTimeout: '30 seconds',
    retry: { maximumAttempts: 3 },
  });

  const git = proxyActivities<OrchestratorActivities>({
    taskQueue: ORCHESTRATOR_QUEUE,
    startToCloseTimeout: '5 minutes',
    retry: { maximumAttempts: 2 },
  });

  const repoMemory = proxyActivities<Pick<OrchestratorActivities, 'proposeRepoMemory'>>({
    taskQueue: ORCHESTRATOR_QUEUE,
    startToCloseTimeout: '3 minutes',
    retry: { maximumAttempts: 2 },
  });

  return async function codeAgentWorkflow(...args: unknown[]): Promise<CodeAgentResult> {
    return runCodeAgentWorkflow(args, {
      orchestrator,
      git: {
        pushAndOpenPR: git.pushAndOpenPR,
        countAgentRevisions: git.countAgentRevisions,
        branchLinks: git.branchLinks,
        proposeRepoMemory: repoMemory.proposeRepoMemory,
      },
      sandboxProvider: createProvider({
        discoverSandboxes: () => orchestrator.discoverSandboxes(),
      }),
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
  options: { invokeTarget?: InvokeTargetFn } = {},
) {
  const orchestrator = proxyActivities<OrchestratorActivities>({
    taskQueue: ORCHESTRATOR_QUEUE,
    startToCloseTimeout: '30 seconds',
    retry: { maximumAttempts: 3 },
  });

  return async function delegationWorkflow(input: DelegationWorkflowInput): Promise<DelegationFinalResult> {
    return runDelegationWorkflow(input, {
      orchestrator,
      sandboxProvider: createProvider({
        discoverSandboxes: () => orchestrator.discoverSandboxes(),
      }),
      ...(options.invokeTarget ? { invokeTarget: options.invokeTarget } : {}),
      workflowInfo,
      nonCancellable: fn => CancellationScope.nonCancellable(fn),
    });
  };
}
