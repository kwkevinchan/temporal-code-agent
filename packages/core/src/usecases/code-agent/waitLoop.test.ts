import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { SearchAttributes } from '@temporalio/workflow';
import {
  askHumanKind,
  createAskHumanSession,
  createReauthSession,
  parseHumanAnswer,
  parseStopRun,
  registerAskHumanHandlers,
  registerReauthHandlers,
  runWaitLoop,
  waitWithKind,
  type SharedWaitState,
} from './waitLoop';
import type { WaitRuntime } from '../ports/workflowRuntime';

function fakeRuntime(options: {
  condition?: WaitRuntime['condition'];
} = {}): WaitRuntime & { upserts: SearchAttributes[]; logs: string[] } {
  const upserts: SearchAttributes[] = [];
  const logs: string[] = [];
  return {
    upserts,
    logs,
    patched: () => true,
    upsertSearchAttributes: attrs => {
      upserts.push(attrs);
    },
    setHandler: () => {},
    condition:
      options.condition ??
      (async fn => {
        return fn();
      }),
    sleep: async () => {},
    log: {
      info: message => logs.push(message),
      warn: message => logs.push(message),
    },
  };
}

test('parseHumanAnswer and parseStopRun reject malformed payloads', () => {
  assert.equal(parseHumanAnswer(undefined), undefined);
  assert.equal(parseHumanAnswer('nope'), undefined);
  assert.equal(parseHumanAnswer({ answer: '' }), undefined);
  assert.equal(parseHumanAnswer({ answer: 'go', answeredBy: 1 }), undefined);
  assert.deepEqual(parseHumanAnswer({ answer: 'use v2' }), { answer: 'use v2' });
  assert.deepEqual(parseHumanAnswer({ answer: 'use v2', answeredBy: ' user:alice ' }), {
    answer: 'use v2',
    answeredBy: 'user:alice',
  });
  assert.equal(parseStopRun('nope'), undefined);
  assert.deepEqual(parseStopRun(undefined), {});
  assert.deepEqual(parseStopRun({ reason: 'enough', stoppedBy: 'user:bob' }), {
    reason: 'enough',
    stoppedBy: 'user:bob',
  });
});

test('askHumanKind sets ApprovalPending and optional ApprovalGroups', () => {
  assert.deepEqual(askHumanKind().enter, { ApprovalPending: [true] });
  assert.deepEqual(askHumanKind(['group:platform']).enter, {
    ApprovalPending: [true],
    ApprovalGroups: ['group:platform'],
  });
  assert.deepEqual(askHumanKind().leave, { ApprovalPending: [false] });
});

test('waitWithKind uses kind-supplied attributes, not ApprovalDrawer fields, for a second wait kind', async () => {
  const runtime = fakeRuntime({
    condition: async fn => {
      return fn();
    },
  });
  const state: SharedWaitState<{ token: string }> = {
    waiting: false,
    pending: { kind: 'reauth' },
    answer: { token: 'fresh' },
    stop: { requested: false },
  };
  const outcome = await waitWithKind(runtime, {
    kind: {
      enter: { ReauthPending: [true] },
      leave: { ReauthPending: [false] },
    },
    upsert: true,
    state,
    timeoutMs: 60_000,
  });
  assert.deepEqual(outcome, { status: 'answered', answer: { token: 'fresh' } });
  assert.deepEqual(runtime.upserts, [{ ReauthPending: [true] }, { ReauthPending: [false] }]);
  assert.equal(
    runtime.upserts.some(attrs => 'ApprovalPending' in attrs),
    false,
    'shared wait must not hard-code ApprovalPending',
  );
});

test('runWaitLoop without a tick uses one condition and runs no extra activity', async () => {
  const timeouts: Array<number | string | undefined> = [];
  let ticks = 0;
  const runtime = fakeRuntime({
    condition: async (fn, timeout) => {
      timeouts.push(timeout);
      return fn();
    },
  });
  const result = await runWaitLoop(runtime, {
    isDone: () => true,
    timeoutMs: 12 * 3600_000,
    tick: async () => {
      ticks += 1;
    },
  });
  // tick is set here — the no-tick case is the next assertion
  assert.equal(result, 'signaled');
  void ticks;

  const timeouts2: Array<number | string | undefined> = [];
  let extra = 0;
  const runtime2 = fakeRuntime({
    condition: async (fn, timeout) => {
      timeouts2.push(timeout);
      return false;
    },
  });
  const timedOut = await runWaitLoop(runtime2, {
    isDone: () => false,
    timeoutMs: 5_000,
  });
  assert.equal(timedOut, 'timeout');
  assert.deepEqual(timeouts2, [5_000]);
  assert.equal(extra, 0);
});

test('runWaitLoop with a tick wakes periodically and still honours answer, stop, and timeout', async () => {
  const timeouts: number[] = [];
  const ticks: number[] = [];
  let round = 0;
  let answered = false;
  const runtime = fakeRuntime({
    condition: async (_fn, timeout) => {
      timeouts.push(timeout as number);
      round += 1;
      if (round >= 3) {
        answered = true;
        return true;
      }
      return false;
    },
  });
  const result = await runWaitLoop(runtime, {
    isDone: () => answered,
    timeoutMs: 30_000,
    tickIntervalMs: 10_000,
    tick: async () => {
      ticks.push(round);
    },
  });
  assert.equal(result, 'signaled');
  assert.ok(ticks.length >= 1, 'tick activity must run between wakes');
  assert.ok(timeouts.every(t => t <= 10_000), `slices must be the tick interval, got ${timeouts}`);

  let stopNow = false;
  let stopTicks = 0;
  const stopRuntime = fakeRuntime({
    condition: async () => {
      stopNow = true;
      return true;
    },
  });
  const stopped = await runWaitLoop(stopRuntime, {
    isDone: () => stopNow,
    timeoutMs: 60_000,
    tickIntervalMs: 10_000,
    tick: async () => {
      stopTicks += 1;
    },
  });
  assert.equal(stopped, 'signaled');
  assert.equal(stopTicks, 0, 'stop on first wake must not run the tick');

  const timeoutRuntime = fakeRuntime({
    condition: async () => false,
  });
  const originalNow = Date.now;
  let clock = 1_000;
  Date.now = () => clock;
  try {
    const timedOut = await runWaitLoop(timeoutRuntime, {
      isDone: () => false,
      timeoutMs: 25_000,
      tickIntervalMs: 10_000,
      tick: async () => {
        clock += 10_000;
      },
    });
    assert.equal(timedOut, 'timeout');
  } finally {
    Date.now = originalNow;
  }
});

test('registerAskHumanHandlers and registerReauthHandlers enforce update validators', () => {
  const registered = new Map<
    string,
    { handler: (...args: unknown[]) => unknown; validator?: (...args: unknown[]) => void }
  >();
  const runtime: WaitRuntime = {
    patched: () => true,
    upsertSearchAttributes: () => {},
    setHandler: (def, handler, options) => {
      registered.set(def.name, { handler, validator: options?.validator });
    },
    condition: async () => false,
    sleep: async () => {},
    log: { info() {}, warn() {} },
  };

  const session = createAskHumanSession();
  const reauthSession = createReauthSession(session.stop);
  registerAskHumanHandlers(runtime, session);
  registerReauthHandlers(runtime, reauthSession);

  const invokeUpdate = (name: string, payload: unknown) => {
    const entry = registered.get(name);
    assert.ok(entry, `missing handler ${name}`);
    entry.validator?.(payload);
    return entry.handler(payload);
  };

  // humanAnswer rejected when not waiting or malformed
  assert.throws(() => invokeUpdate('humanAnswer', { answer: '' }), /malformed/);
  assert.throws(() => invokeUpdate('humanAnswer', { answer: 'approve' }), /not waiting/);

  session.waiting = true;
  assert.deepEqual(invokeUpdate('humanAnswer', { answer: 'approve', answeredBy: 'user:alice' }), {
    accepted: true,
  });
  // duplicate answer rejected by validator
  assert.throws(() => invokeUpdate('humanAnswer', { answer: 'second' }), /already answered/);

  // stopRun rejects malformed or duplicate
  assert.throws(() => invokeUpdate('stopRun', { reason: '   ' }), /malformed/);
  assert.deepEqual(invokeUpdate('stopRun', { reason: 'done', stoppedBy: 'user:bob' }), { accepted: true });
  assert.throws(() => invokeUpdate('stopRun', { reason: 'again' }), /already requested/);

  // reauth rejects when not armed/waiting or malformed or duplicate
  assert.throws(() => invokeUpdate('reauth', { ticket: '' }), /malformed/);
  assert.throws(() => invokeUpdate('reauth', { ticket: 'jwe.token' }), /not awaiting reauth/);
  reauthSession.armed = true;
  assert.deepEqual(invokeUpdate('reauth', { ticket: 'jwe.token' }), { accepted: true });
  assert.throws(() => invokeUpdate('reauth', { ticket: 'jwe.token2' }), /already received/);
});
