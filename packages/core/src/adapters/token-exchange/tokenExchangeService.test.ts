import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { LlmProxy } from '../http/orchestratorHttpServer';
import { orchestratorActivities } from '../temporal-activities';
import { createMemoryOrchestratorStores } from '../store-memory/memoryStores';
import { createPostgresOrchestratorStores } from '../store-postgres/postgresLedgerStores';
import type { RunStore } from '../../domain/ledger/ports';
import { decryptTicket, encryptTicket, readJwtExp, type TicketHeader, type TicketPayload } from './ticket';
import {
  loadCoreTokenExchangeConfig,
  NO_USER_AUTH_MESSAGE,
  REAUTH_MESSAGE,
  TICKET_LIFETIME_SECONDS,
  TokenExchangeService,
  TokenRequestError,
  type TokenExchangeAdapter,
  type TokenExchangeConfig,
} from './tokenExchangeService';

const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';

function makeTestAdapter(fetchImpl: typeof fetch, now: () => number): TokenExchangeAdapter {
  const post = async (body: URLSearchParams) => {
    let res: Response;
    try {
      res = await fetchImpl('http://idp.example/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body,
      });
    } catch {
      throw new TokenRequestError('token request failed', false);
    }
    if (!res.ok) {
      let oauthError: string | undefined;
      try {
        const parsed = (await res.json()) as { error?: unknown };
        if (typeof parsed.error === 'string') oauthError = parsed.error;
      } catch {
        // ignore
      }
      const isClient = res.status === 400 || res.status === 401;
      const errCode = isClient ? oauthError : undefined;
      throw new TokenRequestError(
        `token request failed (${res.status})`,
        errCode === 'invalid_grant' || errCode === 'invalid_token',
        errCode,
      );
    }
    return (await res.json()) as { access_token: string; refresh_token?: string; expires_in?: number };
  };
  return {
    secrets: () => [CLIENT_SECRET],
    async refreshToken(refreshToken) {
      const data = await post(new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: 'code-agent',
        client_secret: CLIENT_SECRET,
      }));
      return {
        accessToken: data.access_token,
        ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
        ...(data.expires_in !== undefined ? { expiresIn: data.expires_in } : {}),
      };
    },
    async exchangeToken(subjectToken, target) {
      const body = new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT,
        subject_token: subjectToken,
        subject_token_type: ACCESS_TOKEN_TYPE,
        audience: target.audience,
        client_id: 'code-agent',
        client_secret: CLIENT_SECRET,
      });
      if (target.scope) body.set('scope', target.scope);
      const data = await post(body);
      const expiresAt =
        data.expires_in !== undefined ? Math.floor(now() / 1000) + data.expires_in : readJwtExp(data.access_token);
      return { accessToken: data.access_token, ...(expiresAt !== undefined ? { expiresAt } : {}) };
    },
  };
}

function makeExchange(opts: {
  config: TokenExchangeConfig;
  runs: RunStore;
  now: () => number;
  fetchImpl: typeof fetch;
}): TokenExchangeService {
  return new TokenExchangeService({
    config: opts.config,
    adapter: makeTestAdapter(opts.fetchImpl, opts.now),
    runs: opts.runs,
    now: opts.now,
  });
}

const KEY = Buffer.alloc(32, 9);
const CLIENT_SECRET = 'client-secret-value';
const ACCESS = 'access-token-plaintext';
const REFRESH = 'refresh-token-plaintext';
const ROTATED = 'rotated-refresh-token';
const UPSTREAM_TOKEN = 'upstream-opaque-token';

const baseEnv: NodeJS.ProcessEnv = {
  TOKEN_EXCHANGE_ENABLED: 'true',
  TOKEN_EXCHANGE_KEY: KEY.toString('base64url'),
  TOKEN_EXCHANGE_TOKEN_URL: 'http://idp.example/token',
  TOKEN_EXCHANGE_CLIENT_ID: 'code-agent',
  TOKEN_EXCHANGE_CLIENT_SECRET: CLIENT_SECRET,
};

function jwt(exp: number): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  return `${header}.${body}.sig`;
}

function ticketHeader(now: number, extra: Partial<TicketHeader> = {}): TicketHeader {
  return {
    alg: 'dir',
    enc: 'A256GCM',
    workflowId: 'wf-1',
    requestedBy: 'user:default/alice',
    exp: Math.floor(Date.now() / 1000) + 300,
    trigger: 'user',
    ...extra,
  };
}

function seal(now: number, payload: TicketPayload, extra: Partial<TicketHeader> = {}): string {
  return encryptTicket(KEY, ticketHeader(now, extra), payload);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function seed(runs: RunStore, runId: string, ticket: string, trigger: 'user' | 'model' = 'user') {
  await runs.register({
    runId,
    trigger,
    initiator: 'user:default/alice',
    verified: true,
    upstreams: ['people'],
    maxTokens: 1_000,
    ttlMs: 120_000,
  });
  await runs.lockRun(runId, async record => ({
    result: true,
    update: { extra: { ...(record?.extra ?? {}), ticket }, trigger },
  }));
}

test('loadCoreTokenExchangeConfig is off by default and validates core ticket settings when on', () => {
  assert.equal(loadCoreTokenExchangeConfig({}), undefined);
  assert.equal(loadCoreTokenExchangeConfig({ TOKEN_EXCHANGE_ENABLED: 'false' }), undefined);
  assert.throws(() => loadCoreTokenExchangeConfig({ TOKEN_EXCHANGE_ENABLED: 'yes' }), /TOKEN_EXCHANGE_ENABLED/);
  assert.throws(() => loadCoreTokenExchangeConfig({ TOKEN_EXCHANGE_ENABLED: 'true' }), /TOKEN_EXCHANGE_KEY/);
  assert.throws(
    () => loadCoreTokenExchangeConfig({ TOKEN_EXCHANGE_ENABLED: 'true', TOKEN_EXCHANGE_KEY: Buffer.alloc(16).toString('base64') }),
    /TOKEN_EXCHANGE_KEY/,
  );
  const cfg = loadCoreTokenExchangeConfig({
    TOKEN_EXCHANGE_ENABLED: 'true',
    TOKEN_EXCHANGE_KEY: KEY.toString('base64'),
    TOKEN_EXCHANGE_REFRESH_INTERVAL: '10m',
  });
  assert.equal(cfg?.refreshIntervalMs, 600_000);
  assert.equal(loadCoreTokenExchangeConfig({ ...baseEnv, TOKEN_EXCHANGE_REFRESH_INTERVAL: '600' })?.refreshIntervalMs, 600_000);
  assert.throws(
    () => loadCoreTokenExchangeConfig({ ...baseEnv, TOKEN_EXCHANGE_REFRESH_INTERVAL: '500ms' }),
    /at least 1 second/,
  );
});

test('acceptTicket stores ciphertext and trigger only when the grant and header match', async () => {
  const now = 1_700_000_000_000;
  const stores = createMemoryOrchestratorStores({ now: () => now });
  const proxy = new LlmProxy({
    upstreamBaseUrl: 'http://127.0.0.1:9/v1',
    upstreamKey: 'llm-key',
    model: 'm',
    runKeyStore: stores.runKeys,
    now: () => now,
  });
  const exchange = makeExchange({
    config: loadCoreTokenExchangeConfig(baseEnv)!,
    runs: stores.runs,
    now: () => now,
    fetchImpl: async () => jsonResponse({ access_token: 'unused-access' }),
  });
  const acts = orchestratorActivities(
    proxy,
    'http://orchestrator:8080/v1',
    undefined,
    undefined,
    undefined,
    {},
    undefined,
    stores.runs,
    exchange,
  );
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (message?: unknown) => {
    warnings.push(String(message));
  };
  const runId = 'wf-1/run-1';
  const good = seal(now, { accessToken: jwt(Math.floor(now / 1000) + 3600), refreshToken: REFRESH });
  try {
    const unverified = await acts.acceptTicket({
      runId,
      workflowId: 'wf-1',
      verified: false,
      requestedBy: 'user:default/alice',
      ticket: good,
      maxTokens: 100,
      ttlSeconds: 60,
    });
    assert.equal(unverified.accepted, false);
    assert.equal(await stores.runs.find(runId), undefined);

    const wrongWorkflow = await acts.acceptTicket({
      runId,
      workflowId: 'other',
      verified: true,
      requestedBy: 'user:default/alice',
      ticket: good,
      maxTokens: 100,
      ttlSeconds: 60,
    });
    assert.equal(wrongWorkflow.accepted, false);

    const wrongUser = await acts.acceptTicket({
      runId,
      workflowId: 'wf-1',
      verified: true,
      requestedBy: 'user:default/bob',
      ticket: good,
      maxTokens: 100,
      ttlSeconds: 60,
    });
    assert.equal(wrongUser.accepted, false);
    assert.equal(await stores.runs.find(runId), undefined);

    const expired = seal(
      now,
      { accessToken: ACCESS },
      { exp: Math.floor(now / 1000) - 10 },
    );
    const expiredResult = await acts.acceptTicket({
      runId,
      workflowId: 'wf-1',
      verified: true,
      requestedBy: 'user:default/alice',
      ticket: expired,
      maxTokens: 100,
      ttlSeconds: 60,
    });
    assert.equal(expiredResult.accepted, false);
    assert.ok(warnings.some(line => line.includes('past its intake deadline')));

    // Past the intake deadline: refused even when it carries a refresh token.
    const expiredKeep = seal(
      now,
      { accessToken: ACCESS, refreshToken: REFRESH },
      { exp: Math.floor(now / 1000) - 10, trigger: 'model' },
    );
    const kept = await acts.acceptTicket({
      runId: 'wf-1/expired',
      workflowId: 'wf-1',
      verified: true,
      requestedBy: 'user:default/alice',
      ticket: expiredKeep,
      maxTokens: 100,
      ttlSeconds: 60,
    });
    assert.equal(kept.accepted, false);
    assert.equal(await stores.runs.find('wf-1/expired'), undefined);

    // Within the deadline but without a refresh token: refused, the run cannot renew it.
    const noRefresh = seal(now, { accessToken: jwt(Math.floor(now / 1000) + 3600) });
    const noRefreshResult = await acts.acceptTicket({
      runId: 'wf-1/norefresh',
      workflowId: 'wf-1',
      verified: true,
      requestedBy: 'user:default/alice',
      ticket: noRefresh,
      maxTokens: 100,
      ttlSeconds: 60,
    });
    assert.equal(noRefreshResult.accepted, false);
    assert.ok(warnings.some(line => line.includes('no refresh token')));
    assert.equal(await stores.runs.find('wf-1/norefresh'), undefined);

    // A stored ticket past its intake deadline is still used: exp is not a token lifetime.
    const storedPastDeadline = 'wf-1/stored-late';
    await seed(
      stores.runs,
      storedPastDeadline,
      seal(now, { accessToken: jwt(Math.floor(now / 1000) + 3600), refreshToken: REFRESH }, { exp: Math.floor(now / 1000) - 3600 }),
    );
    const late = await exchange.userAccessToken(storedPastDeadline);
    assert.equal(late.ok, true);

    const accepted = await acts.acceptTicket({
      runId,
      workflowId: 'wf-1',
      verified: true,
      requestedBy: 'user:default/alice',
      ticket: good,
      maxTokens: 100,
      ttlSeconds: 60,
    });
    assert.deepEqual(
      { accepted: accepted.accepted, trigger: accepted.trigger },
      { accepted: true, trigger: 'user' },
    );
    assert.equal(JSON.stringify(accepted).includes(ACCESS), false);
    assert.equal(JSON.stringify(accepted).includes(REFRESH), false);
    const row = await stores.runs.find(runId);
    assert.equal(row?.trigger, 'user');
    assert.equal(row?.initiator, 'user:default/alice');
    assert.equal(row?.extra.ticket, good);

    await acts.issueRunKey({
      runId,
      ttlSeconds: 30,
      maxTokens: 50,
      mcp: { verified: true, requestedBy: 'user:default/mallory' },
    });
    const reissued = await stores.runs.find(runId);
    assert.equal(reissued?.trigger, 'user');
    assert.equal(reissued?.initiator, 'user:default/alice');
    assert.equal(reissued?.extra.ticket, good);

    assert.equal(warnings.some(line => line.includes(good) || line.includes(REFRESH) || line.includes(ACCESS)), false);
  } finally {
    console.warn = original;
    await proxy.close();
    await stores.close();
  }
});

test('with the switch off a ticket is not decrypted and one warning omits its contents', async () => {
  const stores = createMemoryOrchestratorStores();
  const proxy = new LlmProxy({
    upstreamBaseUrl: 'http://127.0.0.1:9/v1',
    upstreamKey: 'llm-key',
    model: 'm',
    runKeyStore: stores.runKeys,
  });
  const acts = orchestratorActivities(
    proxy,
    'http://orchestrator:8080/v1',
    undefined,
    undefined,
    undefined,
    {},
    undefined,
    stores.runs,
    undefined,
  );
  const garbage = `not-a-jwe-${ACCESS}-${REFRESH}`;
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (message?: unknown) => {
    warnings.push(String(message));
  };
  try {
    const result = await acts.acceptTicket({
      runId: 'wf-1/off',
      workflowId: 'wf-1',
      verified: true,
      requestedBy: 'user:default/alice',
      ticket: garbage,
      maxTokens: 10,
      ttlSeconds: 30,
    });
    assert.deepEqual(result, { accepted: false });
    assert.deepEqual(warnings, ['token exchange is disabled; ignoring the user ticket']);
    assert.equal(warnings.some(line => line.includes(garbage) || line.includes(ACCESS)), false);
    assert.equal(await stores.runs.find('wf-1/off'), undefined);
    const refreshed = await acts.refreshUserTicket({ runId: 'wf-1/off' });
    assert.deepEqual(refreshed, { ok: true });
  } finally {
    console.warn = original;
    await proxy.close();
    await stores.close();
  }
});

test('token exchange sends audience and scope, caches, refreshes near expiry, and stores a rotated refresh token', async () => {
  let now = 1_700_000_000_000;
  const calls: URLSearchParams[] = [];
  const freshAccess = jwt(Math.floor(now / 1000) + 3600);
  const nearAccess = jwt(Math.floor(now / 1000) + 30);
  const refreshedAccess = jwt(Math.floor(now / 1000) + 3600);
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = new URLSearchParams(String(init?.body ?? ''));
    calls.push(body);
    if (body.get('grant_type') === 'refresh_token') {
      return jsonResponse({
        access_token: refreshedAccess,
        refresh_token: ROTATED,
        expires_in: 3600,
      });
    }
    return jsonResponse({ access_token: UPSTREAM_TOKEN, expires_in: 120 });
  };
  const stores = createMemoryOrchestratorStores({ now: () => now });
  const exchange = makeExchange({
    config: loadCoreTokenExchangeConfig(baseEnv)!,
    runs: stores.runs,
    now: () => now,
    fetchImpl,
  });
  const runId = 'wf-1/run';
  await seed(stores.runs, runId, seal(now, { accessToken: freshAccess, refreshToken: REFRESH }));
  try {
    const first = await exchange.authorizationHeader(runId, { name: 'people', audience: 'people-api', scope: 'openid' });
    assert.deepEqual(first, { ok: true, headers: { Authorization: `Bearer ${UPSTREAM_TOKEN}` } });
    const exchangeCall = calls[0];
    assert.equal(exchangeCall.get('grant_type'), TOKEN_EXCHANGE_GRANT);
    assert.equal(exchangeCall.get('subject_token'), freshAccess);
    assert.equal(exchangeCall.get('subject_token_type'), ACCESS_TOKEN_TYPE);
    assert.equal(exchangeCall.get('audience'), 'people-api');
    assert.equal(exchangeCall.get('scope'), 'openid');
    assert.equal(exchangeCall.get('client_id'), 'code-agent');
    assert.equal(exchangeCall.get('client_secret'), CLIENT_SECRET);
    assert.equal(calls.length, 1);

    await exchange.authorizationHeader(runId, { name: 'people', audience: 'people-api', scope: 'openid' });
    assert.equal(calls.length, 1, 'a cached upstream token is reused');

    now += 70_000;
    await exchange.authorizationHeader(runId, { name: 'people', audience: 'people-api' });
    assert.equal(calls.length, 2, 'the cache is dropped shortly before expiry');

    const nearId = 'wf-1/near';
    await seed(stores.runs, nearId, seal(now, { accessToken: nearAccess, refreshToken: REFRESH }));
    calls.length = 0;
    const near = await exchange.authorizationHeader(nearId, { name: 'people', audience: 'people-api' });
    assert.equal(near.ok, true);
    assert.equal(calls[0].get('grant_type'), 'refresh_token');
    assert.equal(calls[0].get('refresh_token'), REFRESH);
    assert.equal(calls[1].get('grant_type'), TOKEN_EXCHANGE_GRANT);
    assert.equal(calls[1].get('subject_token'), refreshedAccess);
    const stored = decryptTicket(KEY, String((await stores.runs.find(nearId))?.extra.ticket));
    assert.equal(stored.payload.accessToken, refreshedAccess);
    assert.equal(stored.payload.refreshToken, ROTATED);
    assert.equal(stored.header.workflowId, 'wf-1');
    assert.equal(stored.header.requestedBy, 'user:default/alice');
    assert.equal(stored.header.trigger, 'user');
    assert.equal(stored.header.exp, Math.floor(now / 1000) + TICKET_LIFETIME_SECONDS);
    assert.ok(exchange.secrets().includes(CLIENT_SECRET));
    assert.ok(exchange.secrets().includes(UPSTREAM_TOKEN));
    assert.ok(exchange.secrets().includes(ROTATED));
    const dumped = JSON.stringify({ calls: calls.map(call => call.toString()), secrets: 'hidden' });
    assert.equal(dumped.includes(REFRESH), true);
    assert.equal(JSON.stringify(near).includes(REFRESH), false);
  } finally {
    await stores.close();
  }
});

test('a failed refresh marks re-login and does not log the token', async () => {
  const now = 1_700_000_000_000;
  const logs: string[] = [];
  const original = console.warn;
  console.warn = (message?: unknown) => {
    logs.push(String(message));
  };
  const stores = createMemoryOrchestratorStores({ now: () => now });
  const fetchImpl: typeof fetch = async () =>
    new Response(JSON.stringify({ error: 'invalid_grant', error_description: REFRESH }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  const exchange = makeExchange({
    config: loadCoreTokenExchangeConfig(baseEnv)!,
    runs: stores.runs,
    now: () => now,
    fetchImpl,
  });
  const runId = 'wf-1/fail';
  const near = jwt(Math.floor(now / 1000) + 10);
  await seed(stores.runs, runId, seal(now, { accessToken: near, refreshToken: REFRESH }, { trigger: 'model' }));
  try {
    const result = await exchange.authorizationHeader(runId, { name: 'people', audience: 'people-api' });
    assert.deepEqual(result, { ok: false, message: REAUTH_MESSAGE });
    const row = await stores.runs.find(runId);
    assert.equal((row?.extra.reauthRequired as { upstream: string }).upstream, 'people');
    assert.equal(typeof (row?.extra.reauthRequired as { at: string }).at, 'string');
    assert.equal(JSON.stringify(result).includes(REFRESH), false);
    assert.equal(JSON.stringify(result).includes(near), false);
    assert.equal(logs.some(line => line.includes(REFRESH) || line.includes(near)), false);

    const bare = 'wf-1/bare';
    await seed(stores.runs, bare, seal(now, { accessToken: 'opaque-access-without-exp' }));
    const missing = await exchange.userAccessToken('wf-1/missing');
    assert.deepEqual(missing, { ok: false, reason: 'no-auth' });
    const header = await exchange.authorizationHeader(bare, { name: 'docs', audience: 'docs-api' });
    assert.equal(header.ok, false);
    if (!header.ok) assert.equal(header.message, NO_USER_AUTH_MESSAGE('docs'));
    assert.equal((await stores.runs.find(bare))?.extra.reauthRequired, undefined);
  } finally {
    console.warn = original;
    await stores.close();
  }
});

test('concurrent refresh is serialized in memory and the second caller sees the updated ticket', async () => {
  const stores = createMemoryOrchestratorStores();
  try {
    await assertSerializedRefresh(stores.runs);
  } finally {
    await stores.close();
  }
});

const DATABASE_URL = process.env.DATABASE_URL;
test(
  'concurrent refresh is serialized in Postgres',
  { skip: !DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS !== 'true' },
  async () => {
    assert.ok(DATABASE_URL, 'DATABASE_URL must be set when REQUIRE_POSTGRES_TESTS=true');
    const stores = await createPostgresOrchestratorStores({ databaseUrl: DATABASE_URL, sweepIntervalMs: 0 });
    try {
      await assertSerializedRefresh(stores.runs, `pg-${Date.now()}`);
    } finally {
      await stores.close();
    }
  },
);

async function assertSerializedRefresh(runs: RunStore, runId = 'wf-1/lock') {
  const now = 1_700_000_000_000;
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let refreshes = 0;
  const refreshedAccess = jwt(Math.floor(now / 1000) + 7200);
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = new URLSearchParams(String(init?.body ?? ''));
    if (body.get('grant_type') === 'refresh_token') {
      refreshes += 1;
      if (refreshes === 1) await gate;
      return jsonResponse({ access_token: refreshedAccess, refresh_token: ROTATED, expires_in: 7200 });
    }
    return jsonResponse({ access_token: UPSTREAM_TOKEN, expires_in: 60 });
  };
  const exchange = makeExchange({
    config: loadCoreTokenExchangeConfig(baseEnv)!,
    runs,
    now: () => now,
    fetchImpl,
  });
  const near = jwt(Math.floor(now / 1000) + 5);
  await seed(runs, runId, seal(now, { accessToken: near, refreshToken: REFRESH }));
  const first = exchange.userAccessToken(runId, 'people');
  const started = Date.now();
  while (refreshes < 1) {
    if (Date.now() - started > 2_000) throw new Error('first refresh did not start');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  let secondDone = false;
  const second = exchange.userAccessToken(runId, 'people').then(result => {
    secondDone = true;
    return result;
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(secondDone, false, 'the second refresh must wait for the row lock');
  assert.equal(refreshes, 1);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(refreshes, 1, 'the waiter re-reads the refreshed ticket');
  if (a.ok && b.ok) {
    assert.equal(a.accessToken, refreshedAccess);
    assert.equal(b.accessToken, refreshedAccess);
  }
  const stored = decryptTicket(KEY, String((await runs.find(runId))?.extra.ticket));
  assert.equal(stored.payload.refreshToken, ROTATED);
}

test('acceptReauthTicket replaces ciphertext only when the header matches the run', async () => {
  const now = 1_700_000_000_000;
  const stores = createMemoryOrchestratorStores({ now: () => now });
  const exchange = makeExchange({
    config: loadCoreTokenExchangeConfig(baseEnv)!,
    runs: stores.runs,
    now: () => now,
    fetchImpl: async () => jsonResponse({ access_token: 'x' }),
  });
  const acts = orchestratorActivities(
    undefined,
    'http://orchestrator:8080/v1',
    undefined,
    undefined,
    undefined,
    {},
    undefined,
    stores.runs,
    exchange,
  );
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (message?: unknown) => {
    warnings.push(String(message));
  };
  const runId = 'wf-1/re';
  const current = seal(now, { accessToken: jwt(Math.floor(now / 1000) + 3600), refreshToken: REFRESH });
  await seed(stores.runs, runId, current);
  await stores.runs.lockRun(runId, async record => ({
    result: true,
    update: { extra: { ...(record?.extra ?? {}), reauthRequired: { upstream: 'people', at: '2026-01-01T00:00:00.000Z' } } },
  }));
  const replacement = seal(now, { accessToken: jwt(Math.floor(now / 1000) + 4000), refreshToken: 'next-refresh' }, { trigger: 'model' });
  try {
    const mismatch = await acts.acceptReauthTicket({
      runId,
      workflowId: 'other',
      requestedBy: 'user:default/alice',
      ticket: replacement,
    });
    assert.equal(mismatch.accepted, false);
    assert.equal((await stores.runs.find(runId))?.extra.ticket, current);

    await stores.runs.register({
      runId: 'wf-1/auto',
      trigger: 'automatic',
      initiator: 'user:default/alice',
      verified: true,
      upstreams: ['people'],
      maxTokens: 10,
      ttlMs: 60_000,
    });
    const automatic = await acts.acceptReauthTicket({
      runId: 'wf-1/auto',
      workflowId: 'wf-1',
      requestedBy: 'user:default/alice',
      ticket: replacement,
    });
    assert.equal(automatic.accepted, false);

    const accepted = await acts.acceptReauthTicket({
      runId,
      workflowId: 'wf-1',
      requestedBy: 'user:default/alice',
      ticket: replacement,
    });
    assert.deepEqual(accepted, { accepted: true });
    const row = await stores.runs.find(runId);
    assert.equal(row?.extra.ticket, replacement);
    assert.equal(row?.extra.reauthRequired, undefined);
    assert.equal(row?.trigger, 'model');
    assert.equal(JSON.stringify(accepted).includes('next-refresh'), false);
    assert.equal(warnings.some(line => line.includes(replacement) || line.includes('next-refresh')), false);

    await acts.clearReauth({ runId });
    const cleared = await stores.runs.find(runId);
    assert.equal(cleared?.extra.ticket, undefined);
    assert.equal(cleared?.extra.reauthRequired, undefined);
    assert.equal(cleared?.trigger, 'model');
    const status = await acts.reauthStatus({ runId });
    assert.deepEqual(status, { trigger: 'model' });
  } finally {
    console.warn = original;
    await stores.close();
  }
});

test('a temporary token endpoint failure does not mark the run for re-login', async () => {
  const now = 1_700_000_000_000;
  const stores = createMemoryOrchestratorStores({ now: () => now });
  let status = 503;
  const fetchImpl: typeof fetch = async () =>
    status === 0
      ? Promise.reject(new Error('network down'))
      : new Response(JSON.stringify({ error: 'server_error' }), { status, headers: { 'content-type': 'application/json' } });
  const exchange = makeExchange({
    config: loadCoreTokenExchangeConfig(baseEnv)!,
    runs: stores.runs,
    now: () => now,
    fetchImpl,
  });
  try {
    for (const [i, code] of [503, 400, 0].entries()) {
      status = code;
      const runId = `wf-1/temp-${i}`;
      const near = jwt(Math.floor(now / 1000) + 10);
      await seed(stores.runs, runId, seal(now, { accessToken: near, refreshToken: REFRESH }, { trigger: 'model' }));
      const result = await exchange.authorizationHeader(runId, { name: 'people', audience: 'people-api' });
      assert.equal(result.ok, false);
      if (!result.ok) assert.match(result.message, /temporarily unavailable/);
      assert.equal((await stores.runs.find(runId))?.extra.reauthRequired, undefined);
    }
  } finally {
    await stores.close();
  }
});

test('the wait tick refreshes on every tick, and ending the run drops its tokens and ticket', async () => {
  const now = 1_700_000_000_000;
  const stores = createMemoryOrchestratorStores({ now: () => now });
  let refreshes = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = new URLSearchParams(String(init?.body ?? ''));
    if (body.get('grant_type') === 'refresh_token') {
      refreshes += 1;
      return new Response(
        JSON.stringify({ access_token: jwt(Math.floor(now / 1000) + 3600), refresh_token: ROTATED, expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ access_token: 'upstream-token', expires_in: 300 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const exchange = makeExchange({
    config: loadCoreTokenExchangeConfig(baseEnv)!,
    runs: stores.runs,
    now: () => now,
    fetchImpl,
  });
  const acts = orchestratorActivities(undefined, 'http://orchestrator:8080/v1', undefined, undefined, undefined, {}, undefined, stores.runs, exchange);
  try {
    const runId = 'wf-1/tick';
    await seed(stores.runs, runId, seal(now, { accessToken: jwt(Math.floor(now / 1000) + 3600), refreshToken: REFRESH }));
    await acts.refreshUserTicket({ runId });
    assert.equal(refreshes, 1, 'a fresh access token is still refreshed while waiting');
    const header = await exchange.authorizationHeader(runId, { name: 'people', audience: 'people-api' });
    assert.equal(header.ok, true);
    assert.equal(exchange.memoryFootprint().cached, 1);
    assert.ok(exchange.secrets().includes('upstream-token'));

    // Revoking while waiting keeps the ticket.
    await acts.revokeRunKey({ runId, waiting: { waiting: true, reason: 'reauth' } });
    assert.equal(typeof (await stores.runs.find(runId))?.extra.ticket, 'string');
    assert.equal(exchange.memoryFootprint().cached, 1);

    await acts.revokeRunKey({ runId, waiting: null });
    assert.deepEqual(exchange.memoryFootprint(), { cached: 0, runs: 0 });
    assert.equal(exchange.secrets().includes('upstream-token'), false);
    assert.equal(exchange.secrets().includes(ROTATED), false);
    assert.equal((await stores.runs.find(runId))?.extra.ticket, undefined);
  } finally {
    await stores.close();
  }
});

test('exchange rejected with invalid_token, invalid_grant, or invalid_request forces a refresh and marks re-login after logout', async () => {
  const now = 1_700_000_000_000;
  const freshAccess = jwt(Math.floor(now / 1000) + 300);
  const refreshedAccess = jwt(Math.floor(now / 1000) + 600);

  // 1. User session revoked (logged out) while access token is still unexpired:
  //    exchange fails with invalid_token / invalid_grant / invalid_request -> forced refresh returns invalid_grant -> reauthRequired.
  for (const errorCode of ['invalid_token', 'invalid_grant', 'invalid_request'] as const) {
    const stores = createMemoryOrchestratorStores({ now: () => now });
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = new URLSearchParams(String(init?.body ?? ''));
      const grant = body.get('grant_type') ?? '';
      calls.push(grant);
      if (grant === TOKEN_EXCHANGE_GRANT) {
        return jsonResponse({ error: errorCode }, 400);
      }
      if (grant === 'refresh_token') {
        return jsonResponse({ error: 'invalid_grant' }, 400);
      }
      return jsonResponse({ error: 'unexpected' }, 500);
    };
    const exchange = makeExchange({
      config: loadCoreTokenExchangeConfig(baseEnv)!,
      runs: stores.runs,
      now: () => now,
      fetchImpl,
    });
    const runId = `wf-1/logout-${errorCode}`;
    await seed(stores.runs, runId, seal(now, { accessToken: freshAccess, refreshToken: REFRESH }));
    try {
      const result = await exchange.authorizationHeader(runId, { name: 'b', audience: 'b-api' });
      assert.deepEqual(result, { ok: false, message: REAUTH_MESSAGE });
      assert.deepEqual(calls, [TOKEN_EXCHANGE_GRANT, 'refresh_token']);
      const row = await stores.runs.find(runId);
      assert.equal((row?.extra.reauthRequired as { upstream: string }).upstream, 'b');
      assert.equal(typeof (row?.extra.reauthRequired as { at: string }).at, 'string');
    } finally {
      await stores.close();
    }
  }

  // 2. Access token rejected by exchange, but forced refresh succeeds -> retries exchange with new token.
  {
    const stores = createMemoryOrchestratorStores({ now: () => now });
    const subjects: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = new URLSearchParams(String(init?.body ?? ''));
      if (body.get('grant_type') === 'refresh_token') {
        return jsonResponse({ access_token: refreshedAccess, refresh_token: ROTATED, expires_in: 600 });
      }
      const subject = body.get('subject_token') ?? '';
      subjects.push(subject);
      if (subject === freshAccess) {
        return jsonResponse({ error: 'invalid_token' }, 400);
      }
      return jsonResponse({ access_token: UPSTREAM_TOKEN, expires_in: 120 });
    };
    const exchange = makeExchange({
      config: loadCoreTokenExchangeConfig(baseEnv)!,
      runs: stores.runs,
      now: () => now,
      fetchImpl,
    });
    const runId = 'wf-1/retry-ok';
    await seed(stores.runs, runId, seal(now, { accessToken: freshAccess, refreshToken: REFRESH }));
    try {
      const result = await exchange.authorizationHeader(runId, { name: 'b', audience: 'b-api' });
      assert.deepEqual(result, { ok: true, headers: { Authorization: `Bearer ${UPSTREAM_TOKEN}` } });
      assert.deepEqual(subjects, [freshAccess, refreshedAccess]);
      assert.equal((await stores.runs.find(runId))?.extra.reauthRequired, undefined);
      const stored = decryptTicket(KEY, String((await stores.runs.find(runId))?.extra.ticket));
      assert.equal(stored.payload.accessToken, refreshedAccess);
      assert.equal(stored.payload.refreshToken, ROTATED);
    } finally {
      await stores.close();
    }
  }

  // 3. Exchange failure with a non-token error (e.g. invalid_client for unknown audience) does not force refresh or mark reauth.
  {
    const stores = createMemoryOrchestratorStores({ now: () => now });
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = new URLSearchParams(String(init?.body ?? ''));
      calls.push(body.get('grant_type') ?? '');
      return jsonResponse({ error: 'invalid_client' }, 400);
    };
    const exchange = makeExchange({
      config: loadCoreTokenExchangeConfig(baseEnv)!,
      runs: stores.runs,
      now: () => now,
      fetchImpl,
    });
    const runId = 'wf-1/bad-audience';
    await seed(stores.runs, runId, seal(now, { accessToken: freshAccess, refreshToken: REFRESH }));
    try {
      const result = await exchange.authorizationHeader(runId, { name: 'b', audience: 'unknown-api' });
      assert.deepEqual(result, { ok: false, message: 'Upstream "b" token exchange failed.' });
      assert.deepEqual(calls, [TOKEN_EXCHANGE_GRANT]);
      assert.equal((await stores.runs.find(runId))?.extra.reauthRequired, undefined);
    } finally {
      await stores.close();
    }
  }

  // 4. Exchange returns invalid_request for a non-session reason (e.g. unpermitted audience):
  //    forced refresh succeeds, retry still fails -> returns normal exchange error without marking reauthRequired.
  {
    const stores = createMemoryOrchestratorStores({ now: () => now });
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = new URLSearchParams(String(init?.body ?? ''));
      const grant = body.get('grant_type') ?? '';
      calls.push(grant);
      if (grant === 'refresh_token') {
        return jsonResponse({ access_token: refreshedAccess, refresh_token: ROTATED, expires_in: 600 });
      }
      return jsonResponse({ error: 'invalid_request' }, 400);
    };
    const exchange = makeExchange({
      config: loadCoreTokenExchangeConfig(baseEnv)!,
      runs: stores.runs,
      now: () => now,
      fetchImpl,
    });
    const runId = 'wf-1/bad-scope';
    await seed(stores.runs, runId, seal(now, { accessToken: freshAccess, refreshToken: REFRESH }));
    try {
      const result = await exchange.authorizationHeader(runId, { name: 'b', audience: 'disallowed-api' });
      assert.deepEqual(result, { ok: false, message: 'Upstream "b" token exchange failed.' });
      assert.deepEqual(calls, [TOKEN_EXCHANGE_GRANT, 'refresh_token', TOKEN_EXCHANGE_GRANT]);
      assert.equal((await stores.runs.find(runId))?.extra.reauthRequired, undefined);
    } finally {
      await stores.close();
    }
  }
});

test('forgetRun logs a warning without leaking tokens when revokeToken fails and still clears the ticket', async () => {
  const now = 1_700_000_000_000;
  const stores = createMemoryOrchestratorStores({ now: () => now });
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (message?: unknown) => {
    warnings.push(String(message));
  };
  let revokedToken: string | undefined;
  const adapter: TokenExchangeAdapter = {
    ...makeTestAdapter(async () => jsonResponse({ access_token: UPSTREAM_TOKEN, expires_in: 300 }), () => now),
    async revokeToken(refreshToken) {
      revokedToken = refreshToken;
      throw new Error('keycloak token revocation failed (500)');
    },
  };
  const exchange = new TokenExchangeService({
    config: loadCoreTokenExchangeConfig(baseEnv)!,
    adapter,
    runs: stores.runs,
    now: () => now,
  });
  const runId = 'wf-1/revoke-500';
  await seed(stores.runs, runId, seal(now, { accessToken: jwt(Math.floor(now / 1000) + 3600), refreshToken: REFRESH }));
  try {
    await exchange.forgetRun(runId, { revoke: true });
    assert.equal(revokedToken, REFRESH);
    assert.equal((await stores.runs.find(runId))?.extra.ticket, undefined);
    assert.equal(exchange.memoryFootprint().cached, 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], new RegExp(`token revocation failed for run ${runId}: keycloak token revocation failed \\(500\\)`));
    assert.equal(warnings[0].includes(REFRESH), false);
    assert.equal(warnings[0].includes(CLIENT_SECRET), false);
  } finally {
    console.warn = origWarn;
    await stores.close();
  }
});

test('forgetRun still clears the cache, tracked secrets and ticket when the adapter skips the IdP revocation', async () => {
  const now = 1_700_000_000_000;
  const stores = createMemoryOrchestratorStores({ now: () => now });
  const skipped: string[] = [];
  const adapter: TokenExchangeAdapter = {
    ...makeTestAdapter(async () => jsonResponse({ access_token: UPSTREAM_TOKEN, expires_in: 300 }), () => now),
    async revokeToken(refreshToken) {
      skipped.push(refreshToken);
    },
  };
  const exchange = new TokenExchangeService({
    config: loadCoreTokenExchangeConfig(baseEnv)!,
    adapter,
    runs: stores.runs,
    now: () => now,
  });
  const runId = 'wf-1/revoke-skipped';
  await seed(stores.runs, runId, seal(now, { accessToken: jwt(Math.floor(now / 1000) + 3600), refreshToken: REFRESH }));
  try {
    await exchange.authorizationHeader(runId, { name: 'catalog', audience: 'catalog' });
    assert.equal(exchange.memoryFootprint().cached, 1);
    await exchange.forgetRun(runId, { revoke: true });
    assert.deepEqual(skipped, [REFRESH]);
    assert.equal((await stores.runs.find(runId))?.extra.ticket, undefined);
    assert.deepEqual(exchange.memoryFootprint(), { cached: 0, runs: 0 });
  } finally {
    await stores.close();
  }
});
