import {
  allHandlersFinished,
  continueAsNew,
  getExternalWorkflowHandle,
  log,
  proxyActivities,
} from '@temporalio/workflow';
import type { UserQuotaState, UserQuotaWorkflowInput } from '../../domain/delegation/types';
import { ORCHESTRATOR_QUEUE } from '../../domain/shared/constants';
import type { OrchestratorActivities } from '../../usecases/ports/orchestratorActivities';
import type { UserQuotaRuntime } from '../../usecases/ports/workflowRuntime';
import { runUserQuota } from '../../usecases/quota/runUserQuota';
import { quotaSlotGranted } from './messages';
import { conditionMet, setMessageHandler } from './workflowBindings';

export type { UserQuotaRuntime };

const defaultQuotaRuntime: UserQuotaRuntime = {
  setHandler: setMessageHandler,
  condition: conditionMet,
  signalGranted: async (delegationWorkflowId, grantedAt) => {
    await getExternalWorkflowHandle(delegationWorkflowId).signal(quotaSlotGranted, { grantedAt });
  },
  allHandlersFinished,
  continueAsNew: input => continueAsNew<typeof userQuotaWorkflow>(input),
  now: () => Date.now(),
  log,
};

/** Temporal reports a closed or missing target only by error name or message text. */
function isExternalNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === 'WorkflowNotFoundError' ||
    error.name === 'ExternalWorkflowExecutionNotFound' ||
    /not found|already completed|terminated/i.test(error.message)
  );
}

export function runUserQuotaWorkflow(
  input: UserQuotaWorkflowInput,
  runtime: UserQuotaRuntime = defaultQuotaRuntime,
): Promise<UserQuotaState> {
  return runUserQuota(input, { isTargetNotFound: isExternalNotFound, ...runtime });
}

export async function userQuotaWorkflow(input: UserQuotaWorkflowInput): Promise<UserQuotaState> {
  const activities = proxyActivities<Pick<OrchestratorActivities, 'isWorkflowRunning'>>({
    taskQueue: ORCHESTRATOR_QUEUE,
    startToCloseTimeout: '15 seconds',
    retry: { maximumAttempts: 2 },
  });
  return runUserQuotaWorkflow(input, {
    ...defaultQuotaRuntime,
    checkWorkflowRunning: async workflowId => (await activities.isWorkflowRunning({ workflowId })).running,
  });
}
