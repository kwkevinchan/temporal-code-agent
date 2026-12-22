import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { UserQuotaState } from '../../domain/delegation/types';
import type { UserQuotaRuntime } from '../ports/workflowRuntime';
import { runUserQuota } from './runUserQuota';

const NOTHING = () => {};

async function passMicrotasks(count: number): Promise<void> {
  for (let i = 0; i < count; i++) await Promise.resolve();
}

/** A runtime without Temporal. `onGrant` runs when a slot is granted. */
function startQuota(onGrant: (id: string, send: (name: string, id: string) => void) => void) {
  const handlers = new Map<string, (...args: never[]) => unknown>();
  const granted: string[] = [];
  const messages = new EventEmitter();
  const send = (name: string, id: string) => {
    handlers.get(name)!({ delegationWorkflowId: id } as never);
    messages.emit('message');
  };
  const runtime: UserQuotaRuntime = {
    setHandler: (def, handler) => void handlers.set(def.name, handler as never),
    condition: async ready => {
      while (!ready()) await new Promise(resolve => messages.once('message', resolve));
      return true;
    },
    signalGranted: async id => {
      granted.push(id);
      onGrant(id, send);
    },
    allHandlersFinished: () => true,
    continueAsNew: async () => assert.fail('unexpected continueAsNew'),
    now: () => 0,
    log: { info: NOTHING, warn: NOTHING },
  };
  void runUserQuota({ owner: 'alice', maxConcurrent: 2, queue: ['first'] }, runtime);
  const state = () => handlers.get('quotaState')!() as UserQuotaState;
  return { granted, send, state };
}

test('a request that arrives right after the slots are granted gets a slot at once', async () => {
  // Covers every microtask around the end of the grant loop, not only the one that used to lose the request.
  for (let delay = 0; delay <= 10; delay++) {
    const { granted } = startQuota((id, send) => {
      if (id === 'first') void passMicrotasks(delay).then(() => send('requestQuotaSlot', 'second'));
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(granted, ['first', 'second'], `request sent after ${delay} microtasks`);
  }
});

test('a release or cancel without an id changes nothing', async () => {
  const { send, state } = startQuota(NOTHING);
  await new Promise(resolve => setImmediate(resolve));
  send('releaseQuotaSlot', '  ');
  send('cancelQuotaRequest', '');
  assert.deepEqual(state(), { owner: 'alice', maxConcurrent: 2, active: ['first'], queue: [] });
});
