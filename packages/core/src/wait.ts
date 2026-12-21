import {
  ApplicationFailure,
  defineQuery,
  defineUpdate,
  type SearchAttributes,
} from '@temporalio/workflow';
import { DEFAULT_WAIT_TICK_MS } from './config';
import type { VerifyResult } from './config';
import { truncateHeadTail } from './truncate';

/**
 * Why a run is waiting for a person.
 * `write_approval` is a write-tool request, not a question.
 * `repo_access` is a read-only repository request, or a mix is still `write_approval` when a write call is included.
 */
export type AskHumanReason = 'verify_failed' | 'revision_limit' | 'agent_question' | 'write_approval' | 'repo_access';

export type PendingQuestion = {
  reason: AskHumanReason;
  question: string;
  lastVerify?: VerifyResult;
  branchUrl?: string;
  changeUrl?: string;
};

export type HumanAnswer = {
  answer: string;
  answeredBy?: string;
};

export type StopRun = {
  reason?: string;
  stoppedBy?: string;
};

export type UpdateAck = {
  accepted: true;
};

export const humanAnswer = defineUpdate<UpdateAck, [HumanAnswer]>('humanAnswer');
export const stopRun = defineUpdate<UpdateAck, [StopRun?]>('stopRun');
export const pendingQuestion = defineQuery<PendingQuestion | undefined>('pendingQuestion');

/** The initiator must sign in again. `ticket` is JWE ciphertext, never a plaintext token. */
export type ReauthUpdate = {
  ticket: string;
};

/** What `pendingReauth` returns while the run is in the re-login wait. */
export type PendingReauth = {
  upstream: string;
  /** When the user authorization was found to be unusable (ISO-8601). */
  at: string;
};

export const reauth = defineUpdate<UpdateAck, [ReauthUpdate]>('reauth');
export const pendingReauth = defineQuery<PendingReauth | undefined>('pendingReauth');

export type WaitLog = {
  info: (message: string, attrs?: Record<string, unknown>) => void;
  warn: (message: string, attrs?: Record<string, unknown>) => void;
};

/**
 * Temporal primitives the wait loop needs. Injected so workflow tests can fake
 * updates (including validators), queries, timers, and search attributes without a test server.
 */
export type WaitRuntime = {
  patched: (id: string) => boolean;
  upsertSearchAttributes: (attrs: SearchAttributes) => void;
  setHandler: (
    def: { name: string },
    handler: (...args: unknown[]) => unknown,
    options?: { validator?: (...args: unknown[]) => void },
  ) => void;
  condition: (fn: () => boolean, timeout?: number) => Promise<boolean>;
  sleep: (duration: number) => Promise<void>;
  /**
   * Optional cancellable sleep used for background timers (such as workspace lease
   * heartbeats while a sandbox activity is running) without interfering with
   * test runtimes that script `condition` for human waits.
   */
  sleepUntil?: (isDone: () => boolean, timeoutMs: number) => Promise<boolean>;
  log: WaitLog;
  /** Clock for the wait loop. Workflows use Temporal's `Date.now` when omitted. */
  now?: () => number;
};

export type WaitKind = {
  /** Search attributes to set on enter. Must not be ApprovalDrawer-specific in shared callers. */
  enter: SearchAttributes;
  /** Search attributes to set on leave (answer, stop, or timeout). */
  leave: SearchAttributes;
};

export type WaitLoopOptions = {
  /** True when an answer or stop has arrived. */
  isDone: () => boolean;
  timeoutMs: number;
  /** Optional activity to run every `tickIntervalMs` while waiting. */
  tick?: () => Promise<void>;
  tickIntervalMs?: number;
};

export type WaitLoopResult = 'signaled' | 'timeout';

/**
 * Wait until `isDone` or `timeoutMs`. When `tick` is set, wake every
 * `tickIntervalMs` (default 10 minutes) and run it; with no tick the wait is a
 * single condition and no extra activity runs.
 */
export async function runWaitLoop(runtime: WaitRuntime, opts: WaitLoopOptions): Promise<WaitLoopResult> {
  const now = runtime.now ?? Date.now;
  if (opts.timeoutMs <= 0) return opts.isDone() ? 'signaled' : 'timeout';
  if (!opts.tick) {
    const ok = await runtime.condition(opts.isDone, opts.timeoutMs);
    return ok ? 'signaled' : 'timeout';
  }
  const interval = opts.tickIntervalMs ?? DEFAULT_WAIT_TICK_MS;
  const started = now();
  while (true) {
    if (opts.isDone()) return 'signaled';
    const elapsed = now() - started;
    const remaining = opts.timeoutMs - elapsed;
    if (remaining <= 0) return 'timeout';
    const slice = Math.min(interval, remaining);
    const ok = await runtime.condition(opts.isDone, slice);
    if (ok) return 'signaled';
    if (opts.isDone()) return 'signaled';
    const after = now() - started;
    if (after >= opts.timeoutMs) return 'timeout';
    await opts.tick();
  }
}

export type SharedWaitOutcome<TAnswer> =
  | { status: 'answered'; answer: TAnswer }
  | { status: 'stopped'; reason?: string; stoppedBy?: string }
  | { status: 'timeout' };

export type SharedWaitState<TAnswer> = {
  waiting: boolean;
  pending: unknown;
  answer?: TAnswer;
  stop: { requested: boolean; reason?: string; stoppedBy?: string };
};

/**
 * Enter a wait: upsert kind-specific search attributes, run the shared loop
 * (timeout, optional tick, stop), then clear the attributes. Revoke/reissue of
 * the run key is the caller's job around this call.
 */
export async function waitWithKind<TAnswer>(
  runtime: WaitRuntime,
  opts: {
    kind: WaitKind;
    upsert: boolean;
    state: SharedWaitState<TAnswer>;
    timeoutMs: number;
    tick?: () => Promise<void>;
    tickIntervalMs?: number;
  },
): Promise<SharedWaitOutcome<TAnswer>> {
  if (opts.upsert) runtime.upsertSearchAttributes(opts.kind.enter);
  opts.state.waiting = true;
  try {
    const result = await runWaitLoop(runtime, {
      isDone: () => opts.state.answer !== undefined || opts.state.stop.requested,
      timeoutMs: opts.timeoutMs,
      tick: opts.tick,
      tickIntervalMs: opts.tickIntervalMs,
    });
    if (opts.state.answer !== undefined) return { status: 'answered', answer: opts.state.answer };
    if (opts.state.stop.requested) {
      return { status: 'stopped', reason: opts.state.stop.reason, stoppedBy: opts.state.stop.stoppedBy };
    }
    return result === 'signaled' && opts.state.stop.requested
      ? { status: 'stopped', reason: opts.state.stop.reason, stoppedBy: opts.state.stop.stoppedBy }
      : { status: 'timeout' };
  } finally {
    opts.state.waiting = false;
    opts.state.pending = undefined;
    if (opts.upsert) runtime.upsertSearchAttributes(opts.kind.leave);
  }
}

export function parseHumanAnswer(payload: unknown): HumanAnswer | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined;
  const rec = payload as Record<string, unknown>;
  if (typeof rec.answer !== 'string' || rec.answer.trim() === '') return undefined;
  const answeredBy = rec.answeredBy;
  if (answeredBy !== undefined && (typeof answeredBy !== 'string' || answeredBy.trim() === '')) return undefined;
  return {
    answer: rec.answer,
    ...(typeof answeredBy === 'string' ? { answeredBy: answeredBy.trim() } : {}),
  };
}

export function parseStopRun(payload: unknown): StopRun | undefined {
  if (payload === undefined || payload === null) return {};
  if (typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const rec = payload as Record<string, unknown>;
  const reason = rec.reason;
  const stoppedBy = rec.stoppedBy;
  if (reason !== undefined && (typeof reason !== 'string' || reason.trim() === '')) return undefined;
  if (stoppedBy !== undefined && (typeof stoppedBy !== 'string' || stoppedBy.trim() === '')) return undefined;
  return {
    ...(typeof reason === 'string' ? { reason: reason.trim() } : {}),
    ...(typeof stoppedBy === 'string' ? { stoppedBy: stoppedBy.trim() } : {}),
  };
}

export type AskHumanSession = SharedWaitState<HumanAnswer> & {
  pending: PendingQuestion | undefined;
};

export function createAskHumanSession(): AskHumanSession {
  return {
    waiting: false,
    pending: undefined,
    stop: { requested: false },
  };
}

export function askHumanKind(approvers?: string[]): WaitKind {
  const enter: SearchAttributes = { ApprovalPending: [true] };
  if (approvers && approvers.length > 0) enter.ApprovalGroups = approvers;
  const leave: SearchAttributes = { ApprovalPending: [false] };
  // An empty list removes the attribute, so the run no longer shows up as
  // awaiting approval from these groups. Only touched when it was set on enter.
  if (approvers && approvers.length > 0) leave.ApprovalGroups = [];
  return { enter, leave };
}

/**
 * Register ask_human query and validated Updates (`humanAnswer`, `stopRun`).
 * Validators reject malformed, out-of-state, or duplicate updates before they
 * enter workflow history.
 */
export function registerAskHumanHandlers(runtime: WaitRuntime, session: AskHumanSession): void {
  runtime.setHandler(pendingQuestion, () => (session.waiting ? session.pending : undefined));
  runtime.setHandler(
    humanAnswer,
    (payload: unknown): UpdateAck => {
      const parsed = parseHumanAnswer(payload);
      if (!parsed) {
        throw ApplicationFailure.nonRetryable('humanAnswer rejected: malformed payload', 'InvalidUpdate');
      }
      session.answer = parsed;
      return { accepted: true };
    },
    {
      validator: (payload: unknown) => {
        if (!parseHumanAnswer(payload)) {
          throw ApplicationFailure.nonRetryable('humanAnswer rejected: malformed payload', 'InvalidUpdate');
        }
        if (!session.waiting) {
          throw ApplicationFailure.nonRetryable('humanAnswer rejected: workflow is not waiting', 'InvalidUpdate');
        }
        if (session.answer !== undefined) {
          throw ApplicationFailure.nonRetryable('humanAnswer rejected: already answered', 'InvalidUpdate');
        }
      },
    },
  );
  runtime.setHandler(
    stopRun,
    (payload: unknown): UpdateAck => {
      const parsed = parseStopRun(payload);
      if (!parsed) {
        throw ApplicationFailure.nonRetryable('stopRun rejected: malformed payload', 'InvalidUpdate');
      }
      // Mutate in place so another wait sharing this object (re-login) sees the stop.
      session.stop.requested = true;
      session.stop.reason = parsed.reason;
      session.stop.stoppedBy = parsed.stoppedBy;
      return { accepted: true };
    },
    {
      validator: (payload: unknown) => {
        if (!parseStopRun(payload)) {
          throw ApplicationFailure.nonRetryable('stopRun rejected: malformed payload', 'InvalidUpdate');
        }
        if (session.stop.requested) {
          throw ApplicationFailure.nonRetryable('stopRun rejected: stop already requested', 'InvalidUpdate');
        }
      },
    },
  );
}

export function reauthKind(): WaitKind {
  return {
    enter: { ReauthPending: [true] },
    leave: { ReauthPending: [false] },
  };
}

export type ReauthSession = SharedWaitState<{ ticket: string }> & {
  pending: PendingReauth | undefined;
  /**
   * True for the whole re-login episode, including ticket validation between
   * loop iterations, so an update that arrives then is not dropped.
   */
  armed: boolean;
};

export function createReauthSession(stop: AskHumanSession['stop']): ReauthSession {
  return {
    waiting: false,
    pending: undefined,
    stop,
    armed: false,
  };
}

export function parseReauthUpdate(payload: unknown): { ticket: string } | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined;
  const ticket = (payload as { ticket?: unknown }).ticket;
  if (typeof ticket !== 'string' || ticket.trim() === '') return undefined;
  return { ticket: ticket.trim() };
}

/** Register the re-login query and validated Update (`reauth`). */
export function registerReauthHandlers(runtime: WaitRuntime, session: ReauthSession): void {
  runtime.setHandler(pendingReauth, () => (session.waiting ? session.pending : undefined));
  runtime.setHandler(
    reauth,
    (payload: unknown): UpdateAck => {
      const parsed = parseReauthUpdate(payload);
      if (!parsed) {
        throw ApplicationFailure.nonRetryable('reauth rejected: malformed payload', 'InvalidUpdate');
      }
      session.answer = { ticket: parsed.ticket };
      return { accepted: true };
    },
    {
      validator: (payload: unknown) => {
        if (!parseReauthUpdate(payload)) {
          throw ApplicationFailure.nonRetryable('reauth rejected: malformed payload', 'InvalidUpdate');
        }
        if (!session.armed && !session.waiting) {
          throw ApplicationFailure.nonRetryable('reauth rejected: workflow is not awaiting reauth', 'InvalidUpdate');
        }
        if (session.answer !== undefined) {
          throw ApplicationFailure.nonRetryable('reauth rejected: ticket already received', 'InvalidUpdate');
        }
      },
    },
  );
}

export function appendHumanAnswer(spec: string, answer: HumanAnswer, maxChars: number): string {
  const who = answer.answeredBy ? ` (${answer.answeredBy})` : '';
  return truncateHeadTail(`${spec}\n\n## Human answer${who}\n${answer.answer}`, maxChars);
}
