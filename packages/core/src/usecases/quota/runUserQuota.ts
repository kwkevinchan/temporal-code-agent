import {
  DEFAULT_MAX_CONCURRENT_PER_USER,
  type QuotaReleaseSignal,
  type QuotaRequestSignal,
  type UserQuotaState,
  type UserQuotaWorkflowInput,
} from '../../domain/delegation/types';
import { messageOf } from '../../domain/shared/errorMessage';
import type { UserQuotaRuntime } from '../ports/workflowRuntime';

const DEFAULT_IDLE_EXIT_MS = 10 * 60 * 1000;
const DEFAULT_LIVENESS_CHECK_INTERVAL_MS = 5 * 60 * 1000;
const CONTINUE_AS_NEW_EVENT_THRESHOLD = 500;

/**
 * Core deterministic per-user concurrency quota workflow logic.
 * Enforces `maxConcurrent` active delegations per user (default 2) with strict
 * FIFO queueing, cancellation while queued, dead-waiter skipping, and periodic
 * active-slot liveness sweeps so force-terminated/timed-out delegations never
 * pin quota slots indefinitely.
 */
export async function runUserQuota(input: UserQuotaWorkflowInput, runtime: UserQuotaRuntime): Promise<UserQuotaState> {
  const owner = input.owner.trim();
  if (!owner) throw new Error('userQuotaWorkflow requires a non-empty owner');
  const {
    idleExitMs = DEFAULT_IDLE_EXIT_MS,
    livenessCheckIntervalMs = DEFAULT_LIVENESS_CHECK_INTERVAL_MS,
    continueAsNewThreshold = CONTINUE_AS_NEW_EVENT_THRESHOLD,
    checkWorkflowRunning,
  } = runtime;
  let maxConcurrent = isPositiveInteger(input.maxConcurrent) ? input.maxConcurrent : DEFAULT_MAX_CONCURRENT_PER_USER;
  const active = [...(input.active ?? [])];
  const queue = [...(input.queue ?? [])];
  /** Set by a message that changed the lists, so that the loop looks at them again. */
  let dirty = queue.length > 0;
  let handledEvents = 0;
  const state = (): UserQuotaState => ({ owner, maxConcurrent, active: [...active], queue: [...queue] });

  runtime.setHandler({ type: 'query', name: 'quotaState' }, state);
  runtime.setHandler({ type: 'signal', name: 'requestQuotaSlot' }, (request: QuotaRequestSignal) => {
    handledEvents += 1;
    const id = request.delegationWorkflowId.trim();
    if (!id) return;
    if (isPositiveInteger(request.maxConcurrent)) maxConcurrent = request.maxConcurrent;
    if (active.includes(id) || queue.includes(id)) return;
    queue.push(id);
    dirty = true;
  });
  // A release and a cancel do the same: the sender may be active or still queued.
  const leave = ({ delegationWorkflowId }: QuotaReleaseSignal) => {
    handledEvents += 1;
    const id = delegationWorkflowId.trim();
    if (!id) return;
    const wasActive = removeFrom(active, id);
    const wasQueued = removeFrom(queue, id);
    if (wasActive || wasQueued) dirty = true;
  };
  runtime.setHandler({ type: 'signal', name: 'releaseQuotaSlot' }, leave);
  runtime.setHandler({ type: 'signal', name: 'cancelQuotaRequest' }, leave);

  /**
   * Promotes waiters in strict FIFO order while slots are available. Clears `dirty` before it
   * returns, because a message can arrive before the caller continues and must still wake the loop.
   */
  async function grantFreeSlots(): Promise<void> {
    while (active.length < maxConcurrent && queue.length > 0) {
      const id = queue.shift()!;
      if (active.includes(id)) continue;
      try {
        await runtime.signalGranted(id, runtime.now());
        active.push(id);
      } catch (error) {
        if (!runtime.isTargetNotFound?.(error)) {
          // Transient error: put the waiter back at the front of the queue and surface the failure.
          queue.unshift(id);
          throw error;
        }
        runtime.log.warn('skipping vanished delegation waiter in quota queue', { owner, delegationWorkflowId: id });
      }
    }
    dirty = false;
  }

  async function evictClosed(isRunning: NonNullable<typeof checkWorkflowRunning>): Promise<void> {
    for (const id of [...active]) {
      const attrs = { owner, delegationWorkflowId: id };
      try {
        if (!(await isRunning(id)) && removeFrom(active, id)) {
          dirty = true;
          runtime.log.warn('evicting closed delegation workflow from active quota slot', attrs);
        }
      } catch (error) {
        runtime.log.warn('quota liveness check failed; keeping active slot for now', {
          ...attrs,
          error: messageOf(error),
        });
      }
    }
  }

  const isIdle = () => active.length === 0 && queue.length === 0;
  while (true) {
    await grantFreeSlots();
    if (handledEvents >= continueAsNewThreshold) {
      await runtime.condition(() => runtime.allHandlersFinished());
      if (!dirty) return runtime.continueAsNew(state());
    } else if (isIdle()) {
      const woken = await runtime.condition(() => dirty, idleExitMs);
      if (!woken && !dirty && isIdle() && runtime.allHandlersFinished()) return state();
    } else if (active.length >= maxConcurrent && queue.length > 0 && checkWorkflowRunning && livenessCheckIntervalMs > 0) {
      const woken = await runtime.condition(() => dirty, livenessCheckIntervalMs);
      if (!woken && !dirty) {
        handledEvents += 1;
        await evictClosed(checkWorkflowRunning);
      }
    } else {
      await runtime.condition(() => dirty);
    }
  }
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function removeFrom(list: string[], id: string): boolean {
  const index = list.indexOf(id);
  if (index < 0) return false;
  list.splice(index, 1);
  return true;
}
