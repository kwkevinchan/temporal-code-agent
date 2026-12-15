import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { LlmProxy, usageOf } from './proxy';

async function upstream() {
  const seen: { auth?: string; body?: any }[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    seen.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [], usage: { total_tokens: 600 } }));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  return { seen, url: `http://127.0.0.1:${(server.address() as any).port}/v1`, close: () => server.close() };
}

const call = (port: number, key: string, body: object = { model: 'gpt-expensive', messages: [] }) =>
  fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });

test('real key and model are set by the proxy, not the client', async () => {
  const up = await upstream();
  const proxy = new LlmProxy({ upstreamBaseUrl: up.url, upstreamKey: 'REAL', model: 'cheap/model' });
  const port = await proxy.listen(0, '127.0.0.1');
  const key = await proxy.issue('wf-1', 60_000, 10_000);
  assert.equal((await call(port, key)).status, 200);
  assert.equal(up.seen[0].auth, 'Bearer REAL');
  assert.equal(up.seen[0].body.model, 'cheap/model');
  await proxy.close();
  up.close();
});

test('unknown, revoked and expired keys are refused', async () => {
  const up = await upstream();
  let clock = 1_000;
  const proxy = new LlmProxy({ upstreamBaseUrl: up.url, upstreamKey: 'REAL', model: 'm', now: () => clock });
  const port = await proxy.listen(0, '127.0.0.1');
  assert.equal((await call(port, 'rk-nope')).status, 401);
  const key = await proxy.issue('wf-2', 5_000, 10_000);
  clock += 6_000;
  assert.equal((await call(port, key)).status, 401);
  const key2 = await proxy.issue('wf-3', 60_000, 10_000);
  await proxy.revoke('wf-3');
  assert.equal((await call(port, key2)).status, 401);
  assert.equal(up.seen.length, 0, 'nothing reached the upstream');
  await proxy.close();
  up.close();
});

test('a run stops at its token limit', async () => {
  const up = await upstream();
  const proxy = new LlmProxy({ upstreamBaseUrl: up.url, upstreamKey: 'REAL', model: 'm' });
  const port = await proxy.listen(0, '127.0.0.1');
  const key = await proxy.issue('wf-4', 60_000, 1_000); // each answer reports 600 tokens
  assert.equal((await call(port, key)).status, 200);
  assert.equal((await call(port, key)).status, 200); // 600 < 1000, still allowed
  assert.equal((await call(port, key)).status, 429); // 1200 >= 1000
  const revoked = await proxy.revoke('wf-4');
  assert.equal(revoked?.used, 1200);
  assert.ok(revoked?.key);
  await proxy.close();
  up.close();
});

test('usage is read from JSON and from the last SSE chunk', () => {
  assert.equal(usageOf('{"usage":{"total_tokens":42}}'), 42);
  assert.equal(usageOf('data: {"usage":{"total_tokens":7}}\n\ndata: {"usage":{"total_tokens":9}}\n\ndata: [DONE]'), 9);
  assert.equal(usageOf('data: [DONE]'), 0);
});
