import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkspaceError } from '@temporal-code-agent/core/workspaceTypes';
import {
  LlmProxy,
  McpGateway,
  createMemoryOrchestratorStores,
  emptyMcpGatewayConfig,
} from './contractHarness.mjs';

const VALID_WS_ID = 'ws-0123456789abcdef0123456789abcdef';
const VALID_LEASE_ID = 'lease-0123456789abcdef0123456789abcdef';

async function startProxy(options = {}) {
  const stores = createMemoryOrchestratorStores();
  const proxy = new LlmProxy({
    upstreamBaseUrl: 'http://127.0.0.1:1/v1',
    upstreamKey: 'upstream-secret',
    model: 'test-model',
    runKeyStore: stores.runKeys,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          choices: [{ message: { role: 'assistant', content: 'ok' } }],
          usage: { total_tokens: 10 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    ...options,
  });
  const port = await proxy.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    stores,
    proxy,
    baseUrl,
    close: () => proxy.close(),
  };
}

test('GET /health returns 200 ok including when a query string is present', async () => {
  const srv = await startProxy();
  try {
    const okRes = await fetch(`${srv.baseUrl}/health`);
    assert.equal(okRes.status, 200);
    assert.equal(await okRes.text(), 'ok');

    const probeRes = await fetch(`${srv.baseUrl}/health?probe=1`);
    assert.equal(probeRes.status, 200);
    assert.equal(await probeRes.text(), 'ok');
  } finally {
    await srv.close();
  }
});

test('POST/GET /mcp contract routes, auth, JSON-RPC errors, protocol version, and disabled 404', async () => {
  // Disabled MCP gateway returns 404
  const disabled = await startProxy();
  try {
    const res = await fetch(`${disabled.baseUrl}/mcp`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 404);
  } finally {
    await disabled.close();
  }

  const stores = createMemoryOrchestratorStores();
  const mcp = new McpGateway({
    config: emptyMcpGatewayConfig(),
    runs: stores.runs,
    calls: stores.mcpCalls,
    maxRequestBytes: 512,
  });
  const srv = await startProxy({ mcp });
  try {
    const key = await srv.proxy.issue('run-mcp', 60_000, 1000);
    await stores.runs.register({
      runId: 'run-mcp',
      trigger: 'user',
      initiator: 'user:default/alice',
      verified: true,
      upstreams: [],
      maxTokens: 1000,
      ttlMs: 60_000,
    });
    const auth = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };

    // Invalid key -> 401 with { error: { message } }
    const unauth = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauth.status, 401);
    const unauthBody = await unauth.json();
    assert.equal(typeof unauthBody?.error?.message, 'string');

    // GET /mcp -> 405 + Allow: POST
    const getRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}` },
    });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get('allow'), 'POST');

    // Body > limit -> 413
    const bigRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(600) } }),
    });
    assert.equal(bigRes.status, 413);

    // Invalid JSON -> 400 (-32700)
    const badJsonRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: auth,
      body: '{not-json',
    });
    assert.equal(badJsonRes.status, 400);
    const badJsonBody = await badJsonRes.json();
    assert.equal(badJsonBody.error.code, -32700);

    // Batch array -> 400 (-32600)
    const batchRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]),
    });
    assert.equal(batchRes.status, 400);
    const batchBody = await batchRes.json();
    assert.equal(batchBody.error.code, -32600);

    // notifications/initialized -> 202
    const notifRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notifRes.status, 202);

    // initialize on /mcp/?q=1 -> 200 with protocolVersion '2025-06-18'
    const initRes = await fetch(`${srv.baseUrl}/mcp/?q=1`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(initRes.status, 200);
    const initBody = await initRes.json();
    assert.equal(initBody.result.protocolVersion, '2025-06-18');

    // ping -> 200
    const pingRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    assert.equal(pingRes.status, 200);
    assert.deepEqual((await pingRes.json()).result, {});

    // unknown method -> 200 (-32601)
    const unknownRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'nonexistent/method' }),
    });
    assert.equal(unknownRes.status, 200);
    assert.equal((await unknownRes.json()).error.code, -32601);
  } finally {
    await srv.close();
  }
});

test('POST /delegation/steps enforces 401, 413 (>64 KiB), 400, and 200', async () => {
  const srv = await startProxy({
    delegationAddStep: async (runId, rawStep) => ({ ok: true, runId, step: rawStep }),
  });
  try {
    const key = await srv.proxy.issue('run-del', 60_000, 1000);
    const auth = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };

    const unauth = await fetch(`${srv.baseUrl}/delegation/steps`, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);

    const tooLarge = await fetch(`${srv.baseUrl}/delegation/steps`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ pad: 'a'.repeat(65 * 1024) }),
    });
    assert.equal(tooLarge.status, 413);

    const badJson = await fetch(`${srv.baseUrl}/delegation/steps`, {
      method: 'POST',
      headers: auth,
      body: '{invalid',
    });
    assert.equal(badJson.status, 400);

    const ok = await fetch(`${srv.baseUrl}/delegation/steps`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ step: { id: 's1', title: 'Check' } }),
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.ok, true);
    assert.equal(body.runId, 'run-del');
  } finally {
    await srv.close();
  }
});

test('GET /repos returns 404 when disabled, 401 without key, 200 when enabled', async () => {
  const disabled = await startProxy();
  try {
    assert.equal((await fetch(`${disabled.baseUrl}/repos`)).status, 404);
  } finally {
    await disabled.close();
  }

  const srv = await startProxy({
    repoAccess: {
      authorizeBundle: async () => undefined,
      listRepos: async () => [{ repo: 'org/repo', branch: 'main', bundleUrl: '/bundle/org/repo/main' }],
    },
  });
  try {
    assert.equal((await fetch(`${srv.baseUrl}/repos`)).status, 401);
    const key = await srv.proxy.issue('run-repos', 60_000, 1000);
    const ok = await fetch(`${srv.baseUrl}/repos`, {
      headers: { authorization: `Bearer ${key}` },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.repos.length, 1);
  } finally {
    await srv.close();
  }
});

test('GET /bundle/:repo/:branch and ?baseCommit= fail closed with 403 and allow 200 when authorized', async () => {
  const srv = await startProxy({
    bundle: async (_repo, _branch, baseCommit) => Buffer.from(`bundle:${baseCommit ?? 'head'}`),
    authorizeBundleBaseCommit: async (_runId, _repo, _branch, baseCommit) =>
      baseCommit === 'allowed-sha' ? undefined : 'baseCommit denied',
  });
  try {
    const key = await srv.proxy.issue('run-bundle', 60_000, 1000);
    const auth = { authorization: `Bearer ${key}` };

    const headOk = await fetch(`${srv.baseUrl}/bundle/org/repo/main`, { headers: auth });
    assert.equal(headOk.status, 200);
    assert.equal(await headOk.text(), 'bundle:head');

    const deniedCommit = await fetch(`${srv.baseUrl}/bundle/org/repo/main?baseCommit=bad-sha`, {
      headers: auth,
    });
    assert.equal(deniedCommit.status, 403);

    const allowedCommit = await fetch(`${srv.baseUrl}/bundle/org/repo/main?baseCommit=allowed-sha`, {
      headers: auth,
    });
    assert.equal(allowedCommit.status, 200);
    assert.equal(await allowedCommit.text(), 'bundle:allowed-sha');
  } finally {
    await srv.close();
  }

  // Without authorizeBundleBaseCommit callback, ?baseCommit= fails closed with 403
  const noCallback = await startProxy({
    bundle: async () => Buffer.from('bundle'),
  });
  try {
    const key = await noCallback.proxy.issue('run-bundle-2', 60_000, 1000);
    const res = await fetch(`${noCallback.baseUrl}/bundle/org/repo/main?baseCommit=any-sha`, {
      headers: { authorization: `Bearer ${key}` },
    });
    assert.equal(res.status, 403);
  } finally {
    await noCallback.close();
  }
});

test('workspace heartbeat and snapshot routes enforce status codes including unified 409 for workspace_lost', async () => {
  let mode = 'ok';
  const srv = await startProxy({
    workspaceSnapshots: {
      maxBytes: 32,
      heartbeat: async () => {
        if (mode === 'expired') throw new WorkspaceError('workspace_expired', 'expired');
        if (mode === 'lost') throw new WorkspaceError('workspace_lost', 'lost');
        return { leaseId: VALID_LEASE_ID };
      },
      save: async () => {
        if (mode === 'expired') throw new WorkspaceError('workspace_expired', 'expired');
        if (mode === 'lost') throw new WorkspaceError('workspace_lost', 'lost');
        return { id: 'snap-1', sha256: '0'.repeat(64), bytes: 4 };
      },
      readLatest: async () => {
        if (mode === 'expired') throw new WorkspaceError('workspace_expired', 'expired');
        if (mode === 'lost') throw new WorkspaceError('workspace_lost', 'lost');
        if (mode === 'missing') return undefined;
        return Buffer.from('gzip-bytes');
      },
    },
  });
  try {
    const key = await srv.proxy.issue('run-ws', 60_000, 1000);
    const auth = { authorization: `Bearer ${key}` };
    const authWithLease = { ...auth, 'x-workspace-lease-id': VALID_LEASE_ID };

    // 401 without key
    assert.equal((await fetch(`${srv.baseUrl}/workspaces/${VALID_WS_ID}/heartbeat`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${srv.baseUrl}/workspaces/${VALID_WS_ID}/snapshots`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${srv.baseUrl}/workspaces/${VALID_WS_ID}/snapshots/latest`)).status, 401);

    // 404 invalid workspace id
    assert.equal(
      (await fetch(`${srv.baseUrl}/workspaces/bad-id/heartbeat`, { method: 'POST', headers: authWithLease })).status,
      404,
    );

    // 400 missing x-workspace-lease-id
    assert.equal(
      (await fetch(`${srv.baseUrl}/workspaces/${VALID_WS_ID}/heartbeat`, { method: 'POST', headers: auth })).status,
      400,
    );
    assert.equal(
      (await fetch(`${srv.baseUrl}/workspaces/${VALID_WS_ID}/snapshots`, { method: 'POST', headers: auth, body: 'hi' })).status,
      400,
    );

    // 413 snapshot too large
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/workspaces/${VALID_WS_ID}/snapshots`, {
          method: 'POST',
          headers: authWithLease,
          body: 'x'.repeat(64),
        })
      ).status,
      413,
    );

    // 410 expired
    mode = 'expired';
    assert.equal(
      (await fetch(`${srv.baseUrl}/workspaces/${VALID_WS_ID}/heartbeat`, { method: 'POST', headers: authWithLease })).status,
      410,
    );
    assert.equal(
      (await fetch(`${srv.baseUrl}/workspaces/${VALID_WS_ID}/snapshots`, { method: 'POST', headers: authWithLease, body: 'ok' })).status,
      410,
    );
    assert.equal(
      (await fetch(`${srv.baseUrl}/workspaces/${VALID_WS_ID}/snapshots/latest`, { headers: auth })).status,
      410,
    );

    // 404 missing snapshot
    mode = 'missing';
    assert.equal(
      (await fetch(`${srv.baseUrl}/workspaces/${VALID_WS_ID}/snapshots/latest`, { headers: auth })).status,
      404,
    );

    // Unlisted WorkspaceError('workspace_lost') returns 409 uniformly across heartbeat, snapshots, and snapshots/latest
    mode = 'lost';
    assert.equal(
      (await fetch(`${srv.baseUrl}/workspaces/${VALID_WS_ID}/heartbeat`, { method: 'POST', headers: authWithLease })).status,
      409,
    );
    assert.equal(
      (await fetch(`${srv.baseUrl}/workspaces/${VALID_WS_ID}/snapshots`, { method: 'POST', headers: authWithLease, body: 'ok' })).status,
      409,
    );
    assert.equal(
      (await fetch(`${srv.baseUrl}/workspaces/${VALID_WS_ID}/snapshots/latest`, { headers: auth })).status,
      409,
    );
  } finally {
    await srv.close();
  }
});

test('POST /patches enforces 201, 401, 413, and strips query strings', async () => {
  const srv = await startProxy({
    maxPatchBytes: 16,
    savePatch: async data => ({ id: 'patch-1', sha256: '0'.repeat(64), bytes: data.byteLength }),
  });
  try {
    const key = await srv.proxy.issue('run-patch', 60_000, 1000);
    const auth = { authorization: `Bearer ${key}` };

    assert.equal((await fetch(`${srv.baseUrl}/patches`, { method: 'POST', body: 'diff' })).status, 401);
    assert.equal((await fetch(`${srv.baseUrl}/patches`, { method: 'POST', headers: auth, body: 'x'.repeat(32) })).status, 413);
    assert.equal((await fetch(`${srv.baseUrl}/patches`, { method: 'POST', headers: auth, body: 'diff' })).status, 201);
    assert.equal((await fetch(`${srv.baseUrl}/patches?x=1`, { method: 'POST', headers: auth, body: 'diff' })).status, 201);
  } finally {
    await srv.close();
  }
});

test('POST /v1/chat/completions enforces 200, 401, 403 (token_limit_reached), and strips query strings', async () => {
  const srv = await startProxy();
  try {
    const key = await srv.proxy.issue('run-llm', 60_000, 10);
    const auth = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };

    assert.equal((await fetch(`${srv.baseUrl}/v1/chat/completions`, { method: 'POST', body: '{}' })).status, 401);

    const okRes = await fetch(`${srv.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(okRes.status, 200);
    await okRes.text();

    // After first call records 10 total_tokens, token limit is reached -> 403 token_limit_reached
    const limitRes = await fetch(`${srv.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi again' }] }),
    });
    assert.equal(limitRes.status, 403);
    const limitBody = await limitRes.json();
    assert.equal(limitBody.error.code, 'token_limit_reached');

    // Query string is stripped so /v1/chat/completions?x=1 matches and returns 200 for a fresh run key
    const queryKey = await srv.proxy.issue('run-llm-query', 60_000, 100);
    const queryRes = await fetch(`${srv.baseUrl}/v1/chat/completions?x=1`, {
      method: 'POST',
      headers: { authorization: `Bearer ${queryKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(queryRes.status, 200);
    await queryRes.text();
  } finally {
    await srv.close();
  }
});
