import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { WorkspaceError } from '../../domain/workspace/types';
import { OAuthClientCredentialsTokenProvider } from '../llm-client/llmAuth';
import { detailedUsageOf, usageOf } from './llmProxyHandler';
import { LlmProxy } from './orchestratorHttpServer';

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
  const limited = await call(port, key);
  assert.equal(limited.status, 403); // 1200 >= 1000
  const limitedBody = (await limited.json()) as { error?: { code?: string; message?: string } };
  assert.equal(limitedBody.error?.code, 'token_limit_reached');
  assert.match(limitedBody.error?.message ?? '', /token limit of 1000 reached/);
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

test('the token counts beside the total are read as the server reports them', () => {
  const openAi = JSON.stringify({
    choices: [{ message: { content: 'the "prompt_tokens": 9 of a quote' } }],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 10 },
    },
  });
  assert.deepEqual(detailedUsageOf(openAi), {
    inputTokens: 100,
    outputTokens: 20,
    cachedInputTokens: 80,
    cacheWriteTokens: 10,
  });
  const sse = 'data: {"usage":null}\n\ndata: {"usage":{"prompt_tokens":7,"completion_tokens":3,"total_tokens":10}}\n\ndata: [DONE]';
  assert.deepEqual(detailedUsageOf(sse), { inputTokens: 7, outputTokens: 3 });
  assert.deepEqual(
    detailedUsageOf('{"usage":{"input_tokens":50,"output_tokens":5,"cache_read_input_tokens":40,"cache_creation_input_tokens":0}}'),
    { inputTokens: 50, outputTokens: 5, cachedInputTokens: 40, cacheWriteTokens: 0 },
  );
  assert.deepEqual(detailedUsageOf('{"usage":{"prompt_tokens":60,"prompt_cache_hit_tokens":48}}'), {
    inputTokens: 60,
    cachedInputTokens: 48,
  });
  assert.deepEqual(detailedUsageOf('{"usage":{"total_tokens":42}}'), {});
  assert.deepEqual(detailedUsageOf('data: [DONE]'), {});
});

test('LlmProxy uses OAuth client_credentials tokens, refreshes before expiry, and retries once on upstream 401', async () => {
  let now = 1_700_000_000_000;
  let tokenSeq = 0;
  let rejectedOnce = false;
  const seenAuth: Array<string | undefined> = [];

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    void raw;
    seenAuth.push(req.headers.authorization);
    // Reject the first request carrying tok-2 with 401 to verify cache clear + single retry.
    if (req.headers.authorization === 'Bearer tok-2' && !rejectedOnce) {
      rejectedOnce = true;
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'token revoked' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 10 } }));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const upstreamUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;

  const auth = new OAuthClientCredentialsTokenProvider(
    {
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'code-agent',
      clientSecret: 'proxy-test-secret',
      refreshSkewSeconds: 60,
    },
    {
      now: () => now,
      fetchImpl: async () => {
        tokenSeq += 1;
        return new Response(JSON.stringify({ access_token: `tok-${tokenSeq}`, expires_in: 300 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  );

  const proxy = new LlmProxy({ upstreamBaseUrl: upstreamUrl, upstreamAuth: auth, model: 'm', now: () => now });
  const port = await proxy.listen(0, '127.0.0.1');
  const runKey = await proxy.issue('wf-oauth', 600_000, 10_000);
  try {
    // 1. Initial call fetches tok-1 and caches it.
    assert.equal((await call(port, runKey)).status, 200);
    assert.equal((await call(port, runKey)).status, 200);
    assert.deepEqual(seenAuth, ['Bearer tok-1', 'Bearer tok-1']);
    assert.equal(tokenSeq, 1);

    // 2. Advance past skew (240 s) -> proactively fetches tok-2; upstream rejects tok-2 with 401 ->
    //    proxy clears cache, fetches tok-3, and retries once to succeed with 200.
    now += 240_000;
    const retried = await call(port, runKey);
    assert.equal(retried.status, 200);
    assert.deepEqual(seenAuth, ['Bearer tok-1', 'Bearer tok-1', 'Bearer tok-2', 'Bearer tok-3']);
    assert.equal(tokenSeq, 3);
  } finally {
    await proxy.close();
    server.close();
  }
});

test('LlmProxy retries at most once on persistent 401 and never logs OAuth secrets on token failure', async () => {
  const secret = 'very-secret-client-credential';
  let upstreamCalls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
      // drain
    }
    upstreamCalls += 1;
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'still unauthorized' } }));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const upstreamUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;

  let tokenCalls = 0;
  const auth = new OAuthClientCredentialsTokenProvider(
    {
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'code-agent',
      clientSecret: secret,
      refreshSkewSeconds: 60,
    },
    {
      fetchImpl: async () => {
        tokenCalls += 1;
        return new Response(JSON.stringify({ access_token: `tok-${tokenCalls}`, expires_in: 300 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  );
  const proxy = new LlmProxy({ upstreamBaseUrl: upstreamUrl, upstreamAuth: auth, model: 'm' });
  const port = await proxy.listen(0, '127.0.0.1');
  const runKey = await proxy.issue('wf-401', 60_000, 10_000);
  try {
    const res = await call(port, runKey);
    assert.equal(res.status, 401);
    assert.equal(upstreamCalls, 2, 'retries exactly once before returning 401');
    assert.equal(tokenCalls, 2);
  } finally {
    await proxy.close();
    server.close();
  }

  // Token failure: error response and console.error must not contain clientSecret.
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  };
  const failingAuth = new OAuthClientCredentialsTokenProvider(
    {
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'code-agent',
      clientSecret: secret,
      refreshSkewSeconds: 60,
    },
    {
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: 'invalid_client', error_description: `leaked ${secret}` }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
    },
  );
  const failingProxy = new LlmProxy({ upstreamBaseUrl: 'http://127.0.0.1:9/v1', upstreamAuth: failingAuth, model: 'm' });
  const failingPort = await failingProxy.listen(0, '127.0.0.1');
  const failingKey = await failingProxy.issue('wf-fail', 60_000, 10_000);
  try {
    const res = await call(failingPort, failingKey);
    assert.equal(res.status, 502);
    const body = await res.text();
    assert.equal(body.includes(secret), false);
    assert.ok(errors.length > 0);
    assert.equal(errors.some(line => line.includes(secret)), false);
  } finally {
    console.error = origError;
    await failingProxy.close();
  }
});

test('LlmProxy strips query strings on /health, /patches, and /chat/completions and returns 409 for unlisted WorkspaceError on snapshots/latest', async () => {
  const up = await upstream();
  const wsId = 'ws-0123456789abcdef0123456789abcdef';
  const proxy = new LlmProxy({
    upstreamBaseUrl: up.url,
    upstreamKey: 'REAL',
    model: 'm',
    savePatch: async data => ({ id: 'patch-1', sha256: '0'.repeat(64), bytes: data.byteLength }),
    workspaceSnapshots: {
      save: async data => ({ id: 'snap-1', sha256: '0'.repeat(64), bytes: data.data.byteLength }),
      readLatest: async () => {
        throw new WorkspaceError('workspace_lost', 'lost');
      },
    },
  });
  const port = await proxy.listen(0, '127.0.0.1');
  const key = await proxy.issue('wf-qs', 60_000, 10_000);
  try {
    const health = await fetch(`http://127.0.0.1:${port}/health?probe=1`);
    assert.equal(health.status, 200);
    assert.equal(await health.text(), 'ok');

    const patch = await fetch(`http://127.0.0.1:${port}/patches?x=1`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}` },
      body: 'diff',
    });
    assert.equal(patch.status, 201);

    const chat = await fetch(`http://127.0.0.1:${port}/v1/chat/completions?api-version=2025`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'm', messages: [] }),
    });
    assert.equal(chat.status, 200);
    await chat.text();

    const snap = await fetch(`http://127.0.0.1:${port}/workspaces/${wsId}/snapshots/latest`, {
      headers: { authorization: `Bearer ${key}` },
    });
    assert.equal(snap.status, 409);
  } finally {
    await proxy.close();
    up.close();
  }
});

test('requests of one run that overlap are limited, and their tokens are booked before they are forwarded', async () => {
  const held: (() => void)[] = [];
  const seen: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    seen.push(JSON.parse(raw));
    held.push(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [], usage: { total_tokens: 100 } }));
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}/v1`;
  const proxy = new LlmProxy({ upstreamBaseUrl: url, upstreamKey: 'REAL', model: 'm' });
  const port = await proxy.listen(0, '127.0.0.1');
  const settle = () => new Promise(resolve => setTimeout(resolve, 300));
  const release = () => held.splice(0).forEach(answer => answer());

  const key = await proxy.issue('wf-many', 60_000, 100_000);
  const calls = Array.from({ length: 10 }, () => call(port, key, { messages: [], n: 20, max_completion_tokens: 1_000 }));
  await settle();
  release();
  const statuses = (await Promise.all(calls)).map(response => response.status);
  assert.equal(statuses.filter(status => status === 200).length, 4);
  assert.equal(statuses.filter(status => status === 429).length, 6);
  assert.equal(seen[0].n, 1);

  const small = await proxy.issue('wf-small', 60_000, 1_000);
  const first = call(port, small, { messages: [], max_completion_tokens: 999_999 });
  await settle();
  assert.equal((await call(port, small)).status, 403, 'the first request holds the whole budget');
  assert.equal(seen.at(-1).max_completion_tokens, 1_000);
  release();
  assert.equal((await first).status, 200);
  const next = call(port, small);
  await settle();
  release();
  assert.equal((await next).status, 200, 'the unused part of the booking is returned');

  // A negative or fractional cap books nothing below 1 and no fraction.
  const odd = await proxy.issue('wf-odd', 60_000, 100_000);
  for (const [sent, forwarded] of [[-500_000, 8192], [1.5, 1], [0.5, 8192]]) {
    const answered = call(port, odd, { messages: [], max_completion_tokens: sent });
    await settle();
    assert.equal(seen.at(-1).max_completion_tokens, forwarded);
    assert.equal(seen.at(-1).max_tokens, forwarded);
    release();
    assert.equal((await answered).status, 200);
  }

  assert.equal((await call(port, key, { messages: ['x'.repeat(9 * 1024 * 1024)] })).status, 413);
  await proxy.close();
  server.close();
});
