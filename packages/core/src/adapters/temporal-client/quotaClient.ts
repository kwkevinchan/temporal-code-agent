import type { Client } from '@temporalio/client';
import type { QuotaWorkflowClient } from '../../usecases/ports/workflowRuntime';
import { addStep, cancelQuotaRequest, releaseQuotaSlot, requestQuotaSlot } from '../temporal-workflow/messages';

export function createTemporalQuotaClient(client: Client): QuotaWorkflowClient {
  return {
    async signalWithStartRequest({ quotaWorkflowId, taskQueue, owner, maxConcurrent, delegationWorkflowId }) {
      await client.workflow.signalWithStart('userQuotaWorkflow', {
        workflowId: quotaWorkflowId,
        taskQueue,
        args: [{ owner, maxConcurrent }],
        signal: requestQuotaSlot,
        signalArgs: [{ delegationWorkflowId, owner, maxConcurrent }],
      });
    },
    // A quota workflow that is gone holds no slot, so there is nothing to give back.
    async signalRelease({ quotaWorkflowId, delegationWorkflowId }) {
      const handle = client.workflow.getHandle(quotaWorkflowId);
      await whenNotFound(undefined, () => handle.signal(releaseQuotaSlot, { delegationWorkflowId }));
    },
    async signalCancel({ quotaWorkflowId, delegationWorkflowId }) {
      const handle = client.workflow.getHandle(quotaWorkflowId);
      await whenNotFound(undefined, () => handle.signal(cancelQuotaRequest, { delegationWorkflowId }));
    },
    isWorkflowRunning(workflowId) {
      return whenNotFound(false, async () => {
        const { status } = await client.workflow.getHandle(workflowId).describe();
        return status.name === 'RUNNING';
      });
    },
    async executeAddStep({ workflowId, step, addedBy }) {
      return client.workflow.getHandle(workflowId).executeUpdate(addStep, {
        args: [{ step, ...(addedBy ? { addedBy } : {}) }],
      });
    },
  };
}

/** Returns `fallback` when the workflow does not exist. */
async function whenNotFound<T>(fallback: T, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (isWorkflowNotFound(error)) return fallback;
    throw error;
  }
}

function isWorkflowNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'WorkflowNotFoundError' || /not found/i.test(error.message);
}
