import {
  ApplicationFailure,
  CancellationScope,
  condition,
  log,
  patched,
  setHandler,
  sleep,
  upsertSearchAttributes,
} from '@temporalio/workflow';
import { WorkflowFailure } from '../../domain/shared/workflowFailure';
import type { CancelScope, DelegationRuntime, WaitRuntime } from '../../usecases/ports/workflowRuntime';

/** Temporal only ends a workflow, or refuses an update, on its own failure types. */
export function toTemporalFailure(error: unknown): unknown {
  if (!(error instanceof WorkflowFailure)) return error;
  const failure = ApplicationFailure.nonRetryable(error.message, error.type);
  failure.stack = error.stack;
  return failure;
}

function withTemporalFailures<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  return (...args) => {
    try {
      return fn(...args);
    } catch (error) {
      throw toTemporalFailure(error);
    }
  };
}

/** Lets use cases register handlers by message name and refuse updates with a `WorkflowFailure`. */
export function bindSetHandler(register: typeof setHandler = setHandler): DelegationRuntime['setHandler'] {
  // The SDK types tie a handler to its message definition. Use cases only name the message.
  const registerByName = register as DelegationRuntime['setHandler'];
  return (def, handler, options) => {
    const validator = options?.validator;
    registerByName(def, withTemporalFailures(handler), validator && { validator: withTemporalFailures(validator) });
  };
}

export const setMessageHandler = bindSetHandler();

/** A cancellation scope that remembers why it was cancelled. */
export class StepScope extends CancellationScope implements CancelScope {
  cancelledBy?: unknown;

  constructor() {
    super();
    this.cancelRequested.catch(error => {
      this.cancelledBy = error;
    });
  }
}

/** Like Temporal's `condition`, but also returns true for a wait without a timeout. */
export async function conditionMet(fn: () => boolean, timeoutMs?: number): Promise<boolean> {
  if (timeoutMs !== undefined) return condition(fn, timeoutMs);
  await condition(fn);
  return true;
}

export const waitRuntime: WaitRuntime = {
  patched,
  upsertSearchAttributes,
  setHandler: setMessageHandler,
  condition: conditionMet,
  sleep: ms => sleep(ms),
  log,
};
