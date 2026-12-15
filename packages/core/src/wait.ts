import { defineQuery, defineSignal, type SearchAttributes } from '@temporalio/workflow';
import { DEFAULT_WAIT_TICK_MS } from './config';
import type { VerifyResult } from './config';
import { truncateHeadTail } from './truncate';

/** Why a coder run is waiting for a person. */
export type AskHumanReason = 'verify_failed' | 'revision_limit' | 'agent_question';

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

export const humanAnswer = defineSignal<[HumanAnswer]>('humanAnswer');
export const stopRun = defineSignal<[StopRun]>('stopRun');
export const pendingQuestion = defineQuery<PendingQuestion | undefined>('pendingQuestion');

export type WaitLog = {
  info: (message: string, attrs?: Record<string, unknown>) => void;
  warn: (message: string, attrs?: Record<string, unknown>) => void;
};

/**
 * Temporal primitives the wait loop needs. Injected so workflow tests can fake
 * signals, queries, timers, and search attributes without a test server.
 */
export type WaitRuntime = {
  patched: (id: string) => boolean;
  upsertSearchAttributes: (attrs: SearchAttributes) => void;
  setHandler: (def: { name: string }, handler: (...args: unknown[]) => unknown) => void;
  condition: (fn: () => boolean, timeout?: number) => Promise<boolean>;
  sleep: (duration: number) => Promise<void>;
  log: WaitLog;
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
  if (opts.timeoutMs <= 0) return opts.isDone() ? 'signaled' : 'timeout';
  if (!opts.tick) {
    const ok = await runtime.condition(opts.isDone, opts.timeoutMs);
    return ok ? 'signaled' : 'timeout';
  }
  const interval = opts.tickIntervalMs ?? DEFAULT_WAIT_TICK_MS;
  const started = Date.now();
  while (true) {
    if (opts.isDone()) return 'signaled';
    const elapsed = Date.now() - started;
    const remaining = opts.timeoutMs - elapsed;
    if (remaining <= 0) return 'timeout';
    const slice = Math.min(interval, remaining);
    const ok = await runtime.condition(opts.isDone, slice);
    if (ok) return 'signaled';
    if (opts.isDone()) return 'signaled';
    const after = Date.now() - started;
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

/** Register ask_human query/signal plus the shared stopRun handler. */
export function registerAskHumanHandlers(runtime: WaitRuntime, session: AskHumanSession): void {
  runtime.setHandler(pendingQuestion, () => (session.waiting ? session.pending : undefined));
  runtime.setHandler(humanAnswer, (payload: unknown) => {
    const parsed = parseHumanAnswer(payload);
    if (!parsed) {
      runtime.log.info('humanAnswer ignored: malformed payload');
      return;
    }
    if (!session.waiting) {
      runtime.log.info('humanAnswer ignored: not waiting');
      return;
    }
    if (session.answer !== undefined) {
      runtime.log.info('humanAnswer ignored: already answered');
      return;
    }
    session.answer = parsed;
  });
  runtime.setHandler(stopRun, (payload: unknown) => {
    const parsed = parseStopRun(payload);
    if (!parsed) {
      runtime.log.info('stopRun ignored: malformed payload');
      return;
    }
    if (session.stop.requested) return;
    session.stop = { requested: true, reason: parsed.reason, stoppedBy: parsed.stoppedBy };
  });
}

export function appendHumanAnswer(spec: string, answer: HumanAnswer, maxChars: number): string {
  const who = answer.answeredBy ? ` (${answer.answeredBy})` : '';
  return truncateHeadTail(`${spec}\n\n## Human answer${who}\n${answer.answer}`, maxChars);
}
