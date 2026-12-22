import {
  ApplicationFailure,
  condition,
  log,
  patched,
  setHandler,
  sleep,
  upsertSearchAttributes,
} from '@temporalio/workflow';
import { WorkflowFailure } from '../../domain/shared/workflowFailure';
import type { WaitRuntime } from '../../usecases/ports/workflowRuntime';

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

export const waitRuntime: WaitRuntime = {
  patched,
  upsertSearchAttributes,
  setHandler: (def, handler, options) => {
    const register = setHandler as WaitRuntime['setHandler'];
    const validator = options?.validator;
    register(def, withTemporalFailures(handler), validator && { validator: withTemporalFailures(validator) });
  },
  condition: async (fn, timeout) => {
    if (timeout === undefined) {
      await condition(fn);
      return true;
    }
    return condition(fn, timeout);
  },
  sleep: ms => sleep(ms),
  log,
};
