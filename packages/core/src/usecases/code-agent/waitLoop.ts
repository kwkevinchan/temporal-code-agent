import { DEFAULT_WAIT_TICK_MS, type VerifyResult } from '../../domain/shared/constants';
import { isRecord } from '../../domain/shared/record';
import { WorkflowFailure } from '../../domain/shared/workflowFailure';
import type { WaitRuntime, WaitSearchAttributes } from '../ports/workflowRuntime';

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

export type WaitKind = {
  /** Search attributes to set on enter. Must not be ApprovalDrawer-specific in shared callers. */
  enter: WaitSearchAttributes;
  /** Search attributes to set on leave (answer, stop, or timeout). */
  leave: WaitSearchAttributes;
};

export type WaitTick = {
  /** Activity to run every `tickIntervalMs` while waiting. */
  tick?: () => Promise<void>;
  tickIntervalMs?: number;
};

export type WaitLoopOptions = WaitTick & {
  /** True when an answer or stop has arrived. */
  isDone: () => boolean;
  timeoutMs: number;
};

export type WaitLoopResult = 'signaled' | 'timeout';

/**
 * Wait until `isDone` or `timeoutMs`. When `tick` is set, wake every
 * `tickIntervalMs` (default 10 minutes) and run it; with no tick the wait is a
 * single condition and no extra activity runs.
 */
export async function runWaitLoop(runtime: WaitRuntime, opts: WaitLoopOptions): Promise<WaitLoopResult> {
  const { isDone, timeoutMs, tick, tickIntervalMs = DEFAULT_WAIT_TICK_MS } = opts;
  if (timeoutMs <= 0) return isDone() ? 'signaled' : 'timeout';
  if (!tick) return (await runtime.condition(isDone, timeoutMs)) ? 'signaled' : 'timeout';
  const now = runtime.now ?? Date.now;
  const started = now();
  let remaining = timeoutMs;
  while (!isDone()) {
    const signaled = await runtime.condition(isDone, Math.min(tickIntervalMs, remaining));
    if (signaled || isDone()) break;
    if (now() - started >= timeoutMs) return 'timeout';
    await tick();
    remaining = timeoutMs - (now() - started);
    if (remaining <= 0) return isDone() ? 'signaled' : 'timeout';
  }
  return 'signaled';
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
  opts: WaitTick & {
    kind: WaitKind;
    upsert: boolean;
    state: SharedWaitState<TAnswer>;
    timeoutMs: number;
  },
): Promise<SharedWaitOutcome<TAnswer>> {
  const { kind, upsert, state, timeoutMs, tick, tickIntervalMs } = opts;
  if (upsert) runtime.upsertSearchAttributes(kind.enter);
  state.waiting = true;
  try {
    const isDone = () => state.answer !== undefined || state.stop.requested;
    await runWaitLoop(runtime, { isDone, timeoutMs, tick, tickIntervalMs });
    if (state.answer !== undefined) return { status: 'answered', answer: state.answer };
    const { requested, reason, stoppedBy } = state.stop;
    return requested ? { status: 'stopped', reason, stoppedBy } : { status: 'timeout' };
  } finally {
    state.waiting = false;
    state.pending = undefined;
    if (upsert) runtime.upsertSearchAttributes(kind.leave);
  }
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isOptionalText = (value: unknown): value is string | undefined => value === undefined || isText(value);

export function parseHumanAnswer(payload: unknown): HumanAnswer | undefined {
  if (!isRecord(payload)) return undefined;
  const { answer, answeredBy } = payload;
  if (!isText(answer) || !isOptionalText(answeredBy)) return undefined;
  return { answer, ...(answeredBy ? { answeredBy: answeredBy.trim() } : {}) };
}

export function parseStopRun(payload: unknown): StopRun | undefined {
  if (payload === undefined || payload === null) return {};
  if (!isRecord(payload)) return undefined;
  const { reason, stoppedBy } = payload;
  if (!isOptionalText(reason) || !isOptionalText(stoppedBy)) return undefined;
  return {
    ...(reason ? { reason: reason.trim() } : {}),
    ...(stoppedBy ? { stoppedBy: stoppedBy.trim() } : {}),
  };
}

export function parseReauthUpdate(payload: unknown): ReauthUpdate | undefined {
  return isRecord(payload) && isText(payload.ticket) ? { ticket: payload.ticket.trim() } : undefined;
}

/**
 * Registers one validated Update. The validator rejects malformed payloads and
 * updates that `refusal` gives a reason for, before they enter workflow history.
 */
function registerUpdate<T>(
  runtime: WaitRuntime,
  name: string,
  update: {
    parse: (payload: unknown) => T | undefined;
    refusal: () => string | undefined;
    apply: (value: T) => void;
  },
): void {
  const reject = (reason: string) => new WorkflowFailure(`${name} rejected: ${reason}`, 'InvalidUpdate');
  const read = (payload: unknown): T => {
    const parsed = update.parse(payload);
    if (!parsed) throw reject('malformed payload');
    return parsed;
  };
  const handler = (payload: unknown): UpdateAck => {
    update.apply(read(payload));
    return { accepted: true };
  };
  const validator = (payload: unknown): void => {
    read(payload);
    const reason = update.refusal();
    if (reason) throw reject(reason);
  };
  runtime.setHandler({ type: 'update', name }, handler, { validator });
}

export type AskHumanSession = SharedWaitState<HumanAnswer> & {
  pending: PendingQuestion | undefined;
};

export function createAskHumanSession(): AskHumanSession {
  return { waiting: false, pending: undefined, stop: { requested: false } };
}

export function askHumanKind(approvers: string[] = []): WaitKind {
  const hasGroups = approvers.length > 0;
  return {
    enter: { ApprovalPending: [true], ...(hasGroups ? { ApprovalGroups: approvers } : {}) },
    // An empty list removes the attribute, so the run no longer shows up as
    // awaiting approval from these groups. Only touched when it was set on enter.
    leave: { ApprovalPending: [false], ...(hasGroups ? { ApprovalGroups: [] } : {}) },
  };
}

/** Register the `pendingQuestion` query and the `humanAnswer` and `stopRun` Updates. */
export function registerAskHumanHandlers(runtime: WaitRuntime, session: AskHumanSession): void {
  runtime.setHandler({ type: 'query', name: 'pendingQuestion' }, () => (session.waiting ? session.pending : undefined));
  registerUpdate(runtime, 'humanAnswer', {
    parse: parseHumanAnswer,
    refusal: () => {
      if (!session.waiting) return 'workflow is not waiting';
      return session.answer !== undefined ? 'already answered' : undefined;
    },
    apply: answer => {
      session.answer = answer;
    },
  });
  registerUpdate(runtime, 'stopRun', {
    parse: parseStopRun,
    refusal: () => (session.stop.requested ? 'stop already requested' : undefined),
    apply: ({ reason, stoppedBy }) => {
      // Mutate in place so another wait sharing this object (re-login) sees the stop.
      Object.assign(session.stop, { requested: true, reason, stoppedBy });
    },
  });
}

export function reauthKind(): WaitKind {
  return {
    enter: { ReauthPending: [true] },
    leave: { ReauthPending: [false] },
  };
}

export type ReauthSession = SharedWaitState<ReauthUpdate> & {
  pending: PendingReauth | undefined;
  /**
   * True for the whole re-login episode, including ticket validation between
   * loop iterations, so an update that arrives then is not dropped.
   */
  armed: boolean;
};

export function createReauthSession(stop: AskHumanSession['stop']): ReauthSession {
  return { waiting: false, pending: undefined, stop, armed: false };
}

/** Register the re-login query and validated Update (`reauth`). */
export function registerReauthHandlers(runtime: WaitRuntime, session: ReauthSession): void {
  runtime.setHandler({ type: 'query', name: 'pendingReauth' }, () => (session.waiting ? session.pending : undefined));
  registerUpdate(runtime, 'reauth', {
    parse: parseReauthUpdate,
    refusal: () => {
      if (!session.armed && !session.waiting) return 'workflow is not awaiting reauth';
      return session.answer !== undefined ? 'ticket already received' : undefined;
    },
    apply: update => {
      session.answer = update;
    },
  });
}
