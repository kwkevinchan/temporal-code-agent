import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { sandboxToken } from '../env-config/sandboxAuth';
import { SandboxDispatcher, type DispatchConnection } from '../sandbox-dispatch/sandboxDispatcher';
import { LlmProxy } from './orchestratorHttpServer';

const SECRET = 'sandbox-secret-for-tests-0123456789';

test('sandbox task routes refuse a missing or wrong token and an unknown shard', async () => {
  let polls = 0;
  const connection = {
    workflowService: {
      pollActivityTaskQueue: async () => {
        polls += 1;
        return {};
      },
    },
    withAbortSignal: <T>(_signal: AbortSignal, fn: () => Promise<T>) => fn(),
    withDeadline: <T>(_deadline: number, fn: () => Promise<T>) => fn(),
  } as unknown as DispatchConnection;
  const proxy = new LlmProxy({
    upstreamBaseUrl: 'http://127.0.0.1:1/v1',
    upstreamKey: 'unused',
    model: 'test-model',
    sandboxDispatch: new SandboxDispatcher({ connection, namespace: 'default', secret: SECRET }),
  });
  const port = await proxy.listen(0, '127.0.0.1');
  const post = (path: string, token?: string, body: unknown = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: token ? { authorization: `Bearer ${token}` } : {},
      body: JSON.stringify(body),
    }).then(response => response.status);

  try {
    for (const route of ['poll', 'heartbeat', 'result']) {
      assert.equal(await post(`/sandbox/0/${route}`), 401, route);
      assert.equal(await post(`/sandbox/0/${route}`, 'wrong'), 403, route);
      // The token of one shard does not open another one.
      assert.equal(await post(`/sandbox/0/${route}`, sandboxToken(SECRET, 1)), 403, route);
      for (const shard of ['32', '-1', '01', 'x']) {
        assert.equal(await post(`/sandbox/${shard}/${route}`, sandboxToken(SECRET, 0)), 404, `${route} ${shard}`);
      }
    }
    assert.equal(polls, 0);

    assert.equal(await post('/sandbox/0/poll', sandboxToken(SECRET, 0)), 204);
    assert.equal(polls, 1);
    const forged = { handle: 'dGFzaw.c2ln', completed: {} };
    assert.equal(await post('/sandbox/0/result', sandboxToken(SECRET, 0), forged), 403);
  } finally {
    await proxy.close();
  }
});
