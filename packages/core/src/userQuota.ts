import {
  allHandlersFinished,
  condition,
  continueAsNew,
  getExternalWorkflowHandle,
  log,
  setHandler,
} from '@temporalio/workflow';
import {
  cancelQuotaRequest,
  DEFAULT_MAX_CONCURRENT_PER_USER,
  quotaSlotGranted,
  quotaState,
  releaseQuotaSlot,
  requestQuotaSlot,
  type UserQuotaState,
  type UserQuotaWorkflowInput,
} from './delegationTypes';

const DEFAULT_IDLE_EXIT_MS = 10 * 60 * 1000;
const CONTINUE_AS_NEW_EVENT_THRESHOLD = 500;

export type UserQuotaRuntime = {
  setHandler: typeof setHandler;
  condition: (fn: () => boolean, timeoutMs?: number) => Promise<boolean>;
  signalGranted: (delegationWorkflowId: string, grantedAt: number) => Promise<void>;
  allHandlersFinished: () => boolean;
  continueAsNew: (input: UserQuotaWorkflowInput) => Promise<never>;
  now: () => number;
  log: { info: (msg: string, attrs?: Record<string, unknown>) => void; warn: (msg: string, attrs?: Record<string, unknown>) => void };
  idleExitMs?: number;
  continueAsNewThreshold?: number;
};

const defaultQuotaRuntime: UserQuotaRuntime = {
  setHandler,
  condition: async (fn, timeoutMs) => {
    if (timeoutMs === undefined) {
      await condition(fn);
      return true;
    }
    return condition(fn, timeoutMs);
  },
  signalGranted: async (delegationWorkflowId, grantedAt) => {
    await getExternalWorkflowHandle(delegationWorkflowId).signal(quotaSlotGranted, { grantedAt });
  },
  allHandlersFinished,
  continueAsNew: input => continueAsNew<typeof userQuotaWorkflow>(input),
  now: () => Date.now(),
  log,
};

function isExternalNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === 'WorkflowNotFoundError' ||
    error.name === 'ExternalWorkflowExecutionNotFound' ||
    /not found|already completed|terminated/i.test(error.message)
  );
}

/**
 * Core deterministic per-user concurrency quota workflow logic.
 * Enforces `maxConcurrent` active delegations per user (default 2) with strict
 * FIFO queueing, cancellation while queued, and dead-waiter skipping so a
 * terminated/expired waiter never stalls the queue.
 */
export async function runUserQuotaWorkflow(
  input: UserQuotaWorkflowInput,
  runtime: UserQuotaRuntime = defaultQuotaRuntime,
): Promise<UserQuotaState> {
  const owner = input.owner.trim();
  if (!owner) {
    throw new Error('userQuotaWorkflow requires a non-empty owner');
  }
  let maxConcurrent =
    typeof input.maxConcurrent === 'number' && Number.isInteger(input.maxConcurrent) && input.maxConcurrent > 0
      ? input.maxConcurrent
      : DEFAULT_MAX_CONCURRENT_PER_USER;

  const active: string[] = [...(input.active ?? [])];
  const queue: string[] = [...(input.queue ?? [])];
  let dirty = queue.length > 0;
  let handledEvents = 0;

  const idleExitMs = runtime.idleExitMs ?? DEFAULT_IDLE_EXIT_MS;
  const continueThreshold = runtime.continueAsNewThreshold ?? CONTINUE_AS_NEW_EVENT_THRESHOLD;

  runtime.setHandler(quotaState, () => ({
    owner,
    maxConcurrent,
    active: [...active],
    queue: [...queue],
  }));

  runtime.setHandler(requestQuotaSlot, req => {
    handledEvents += 1;
    const id = req.delegationWorkflowId.trim();
    if (!id) return;
    if (
      typeof req.maxConcurrent === 'number' &&
      Number.isInteger(req.maxConcurrent) &&
      req.maxConcurrent > 0
    ) {
      maxConcurrent = req.maxConcurrent;
    }
    if (active.includes(id) || queue.includes(id)) return;
    queue.push(id);
    dirty = true;
  });

  runtime.setHandler(releaseQuotaSlot, rel => {
    handledEvents += 1;
    const id = rel.delegationWorkflowId.trim();
    if (!id) return;
    const activeIdx = active.indexOf(id);
    if (activeIdx >= 0) {
      active.splice(activeIdx, 1);
      dirty = true;
    }
    const queueIdx = queue.indexOf(id);
    if (queueIdx >= 0) {
      queue.splice(queueIdx, 1);
      dirty = true;
    }
  });

  runtime.setHandler(cancelQuotaRequest, cancel => {
    handledEvents += 1;
    const id = cancel.delegationWorkflowId.trim();
    if (!id) return;
    const queueIdx = queue.indexOf(id);
    if (queueIdx >= 0) {
      queue.splice(queueIdx, 1);
      dirty = true;
    }
    const activeIdx = active.indexOf(id);
    if (activeIdx >= 0) {
      active.splice(activeIdx, 1);
      dirty = true;
    }
  });

  while (true) {
    // Promote waiters in strict FIFO order whenever slots are available.
    while (active.length < maxConcurrent && queue.length > 0) {
      const nextId = queue.shift()!;
      if (active.includes(nextId)) continue;
      try {
        await runtime.signalGranted(nextId, runtime.now());
        active.push(nextId);
      } catch (error) {
        if (isExternalNotFound(error)) {
          runtime.log.warn('skipping vanished delegation waiter in quota queue', {
            owner,
            delegationWorkflowId: nextId,
          });
          continue;
        }
        // Transient error: put waiter back at the front of the FIFO queue and surface failure.
        queue.unshift(nextId);
        throw error;
      }
    }

    dirty = false;

    if (handledEvents >= continueThreshold) {
      await runtime.condition(() => runtime.allHandlersFinished());
      if (!dirty) {
        return runtime.continueAsNew({
          owner,
          maxConcurrent,
          active: [...active],
          queue: [...queue],
        });
      }
      continue;
    }

    if (active.length === 0 && queue.length === 0) {
      const woken = await runtime.condition(() => dirty, idleExitMs);
      if (!woken && !dirty && active.length === 0 && queue.length === 0 && runtime.allHandlersFinished()) {
        return { owner, maxConcurrent, active: [], queue: [] };
      }
      continue;
    }

    await runtime.condition(() => dirty);
  }
}

export async function userQuotaWorkflow(input: UserQuotaWorkflowInput): Promise<UserQuotaState> {
  return runUserQuotaWorkflow(input);
}
