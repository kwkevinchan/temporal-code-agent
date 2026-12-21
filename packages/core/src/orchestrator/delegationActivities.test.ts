import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveContractOperation, validateJsonSchema } from '../contractValidator';
import type { DelegationFinalResult, WorkflowContract } from '../delegationTypes';
import { createDelegationActivities, parseDelegationConfig } from './delegationActivities';
import { decryptTicket, encryptTicket, readJwtSub } from './mcp/ticket';
import { TokenExchangeService, type TokenExchangeAdapter } from './mcp/tokenExchange';
import { createMemoryOrchestratorStores } from './store/memory';

const KEY = Buffer.alloc(32, 0x42);

function fakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function makeTicket(args: {
  workflowId: string;
  requestedBy: string;
  refreshToken: string;
  accessToken?: string;
  exp?: number;
}): string {
  return encryptTicket(
    KEY,
    {
      alg: 'dir',
      enc: 'A256GCM',
      workflowId: args.workflowId,
      requestedBy: args.requestedBy,
      exp: args.exp ?? Math.floor(Date.now() / 1000) + 3600,
      trigger: 'user',
    },
    {
      ...(args.accessToken ? { accessToken: args.accessToken } : {}),
      refreshToken: args.refreshToken,
    },
  );
}

test('offline delegation ticket: refresh-token-only JWE, per-call fresh exchange with refresh rotation, and active revocation of latest rotated token', async () => {
  const stores = createMemoryOrchestratorStores();
  const refreshCalls: string[] = [];
  const secondaryCalls: Array<{ accessToken: string; url: string }> = [];
  const revokedTokens: string[] = [];
  let rotateCounter = 0;

  const adapter: TokenExchangeAdapter = {
    async refreshToken(refreshToken) {
      refreshCalls.push(refreshToken);
      rotateCounter += 1;
      return {
        accessToken: fakeJwt({ sub: 'user:default/alice', exp: Math.floor(Date.now() / 1000) + 3600, n: rotateCounter }),
        refreshToken: `offline-rt-rotated-${rotateCounter}`,
        expiresIn: 3600,
      };
    },
    async exchangeToken() {
      throw new Error('not used in twoStageExchange');
    },
    async exchangeSecondaryToken(accessToken, url) {
      secondaryCalls.push({ accessToken, url });
      return {
        token: fakeJwt({ sub: 'user:default/alice', scope: 'backstage-actions:read backstage-actions:write', n: rotateCounter }),
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    },
    async revokeToken(refreshToken) {
      revokedTokens.push(refreshToken);
    },
  };

  const exchange = new TokenExchangeService({
    config: { key: KEY, refreshIntervalMs: 60_000, ticketLifetimeSeconds: 300 },
    adapter,
    runs: stores.runs,
  });

  const activities = createDelegationActivities({
    runStore: stores.runs,
    exchange,
    mcpCalls: stores.mcpCalls,
  });

  const initialRefresh = 'SECRET_OFFLINE_RT_INITIAL_999';
  const ticket = makeTicket({
    workflowId: 'wf-del-1',
    requestedBy: 'user:default/alice',
    refreshToken: initialRefresh,
  });

  // Ciphertext itself must never contain plaintext refresh token.
  assert.equal(ticket.includes(initialRefresh), false);

  // Wrong owner / wrong workflow / unverified / expired are rejected.
  assert.deepEqual(
    await activities.acceptDelegationAuth({
      runId: 'wf-del-1/run-1',
      workflowId: 'wf-del-1',
      verified: false,
      owner: 'user:default/alice',
      ticket,
      maxTokens: 100_000,
      ttlSeconds: 3600,
    }),
    { accepted: false },
  );
  assert.deepEqual(
    await activities.acceptDelegationAuth({
      runId: 'wf-del-1/run-1',
      workflowId: 'wf-del-1',
      verified: true,
      owner: 'user:default/bob',
      ticket,
      maxTokens: 100_000,
      ttlSeconds: 3600,
    }),
    { accepted: false },
  );

  // Valid acceptance stores ONLY ciphertext + offlineDelegation flag.
  const accepted = await activities.acceptDelegationAuth({
    runId: 'wf-del-1/run-1',
    workflowId: 'wf-del-1',
    verified: true,
    owner: 'user:default/alice',
    ticket,
    maxTokens: 100_000,
    ttlSeconds: 3600,
  });
  assert.deepEqual(accepted, { accepted: true });

  const storedBefore = await stores.runs.find('wf-del-1/run-1');
  assert.ok(storedBefore);
  assert.equal(storedBefore.extra.offlineDelegation, true);
  assert.equal(JSON.stringify(storedBefore).includes(initialRefresh), false, 'plaintext must never be stored');

  // Every tool call performs a FRESH exchange (zero cross-call caching) and rotates refresh token!
  const target = {
    name: 'backstage',
    audience: 'backstage',
    twoStageExchange: true,
    backstageAuthUrl: 'http://backstage.local/api/auth/keycloak-bearer/refresh',
  };
  const h1 = await exchange.authorizationHeader('wf-del-1/run-1', target);
  assert.equal(h1.ok, true);
  const h2 = await exchange.authorizationHeader('wf-del-1/run-1', target);
  assert.equal(h2.ok, true);
  assert.notEqual(h1.ok && h1.headers.Authorization, h2.ok && h2.headers.Authorization);

  // Call 1 used initialRefresh; Call 2 used rotated #1 and saved rotated #2!
  assert.deepEqual(refreshCalls, [initialRefresh, 'offline-rt-rotated-1']);
  assert.equal(secondaryCalls.length, 2);

  const storedAfterRotate = await stores.runs.find('wf-del-1/run-1');
  assert.ok(typeof storedAfterRotate?.extra.ticket === 'string');
  const openedAfterRotate = decryptTicket(KEY, storedAfterRotate.extra.ticket);
  assert.equal(openedAfterRotate.payload.refreshToken, 'offline-rt-rotated-2');

  // Revoke actively revokes the LATEST rotated refresh token (not the stale initial one) and wipes ticket.
  const revoked = await activities.revokeDelegationAuth({ runId: 'wf-del-1/run-1' });
  assert.deepEqual(revoked, { revoked: true });
  assert.deepEqual(revokedTokens, ['offline-rt-rotated-2']);

  const storedAfterRevoke = await stores.runs.find('wf-del-1/run-1');
  assert.equal(storedAfterRevoke?.extra.ticket, undefined);
  await stores.close();
});

test('deliverDelegationResult enforces owner-only identity (run initiator + JWT sub) and invokes Backstage actions API', async () => {
  const stores = createMemoryOrchestratorStores();
  let tokenSubToMint = 'user:default/alice';
  const fetchRequests: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];

  const adapter: TokenExchangeAdapter = {
    async refreshToken() {
      return {
        accessToken: fakeJwt({ sub: tokenSubToMint, exp: Math.floor(Date.now() / 1000) + 3600 }),
        refreshToken: 'rt-rotated',
        expiresIn: 3600,
      };
    },
    async exchangeToken() {
      throw new Error('unused');
    },
    async exchangeSecondaryToken() {
      return {
        token: fakeJwt({ sub: tokenSubToMint, scope: 'backstage-actions:write' }),
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    },
    async revokeToken() {},
  };

  const exchange = new TokenExchangeService({
    config: { key: KEY, refreshIntervalMs: 60_000, ticketLifetimeSeconds: 300 },
    adapter,
    runs: stores.runs,
  });

  const activities = createDelegationActivities({
    runStore: stores.runs,
    exchange,
    config: parseDelegationConfig({
      DELEGATION_BACKSTAGE_BASE_URL: 'http://backstage.internal:7007',
      DELEGATION_RESULT_PLUGIN_ID: 'ai-chat',
      DELEGATION_RESULT_ACTION_ID: 'deliver-delegation-result',
    }),
    fetchImpl: (async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      fetchRequests.push({
        url: String(url),
        auth: headers.authorization ?? '',
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ output: { ok: true } }), { status: 200 });
    }) as typeof fetch,
  });

  const ticket = makeTicket({
    workflowId: 'wf-deliver-1',
    requestedBy: 'user:default/alice',
    refreshToken: 'rt-initial',
  });
  await activities.acceptDelegationAuth({
    runId: 'wf-deliver-1/run-1',
    workflowId: 'wf-deliver-1',
    verified: true,
    owner: 'user:default/alice',
    ticket,
    maxTokens: 100_000,
    ttlSeconds: 3600,
  });

  const finalResult: DelegationFinalResult = {
    delegationId: 'wf-deliver-1',
    owner: 'user:default/alice',
    status: 'completed',
    summary: 'Delegation completed 1/1 step(s).',
    steps: [],
    usedTokens: 420,
    toolCalls: 2,
    executionMs: 1200,
    circuitBreakerTripped: false,
  };

  // Happy path: owner matches run initiator AND Backstage token sub.
  const ok = await activities.deliverDelegationResult({
    runId: 'wf-deliver-1/run-1',
    owner: 'user:default/alice',
    delivery: { conversationId: 'conv-alice-1' },
    result: finalResult,
  });
  assert.deepEqual(ok, { delivered: true, statusCode: 200 });
  assert.equal(fetchRequests.length, 1);
  assert.equal(
    fetchRequests[0].url,
    'http://backstage.internal:7007/api/ai-chat/.backstage/actions/v1/actions/deliver-delegation-result/invoke',
  );
  assert.equal(readJwtSub(fetchRequests[0].auth.replace(/^Bearer /, '')), 'user:default/alice');
  assert.equal((fetchRequests[0].body.input as Record<string, unknown>).owner, 'user:default/alice');
  assert.equal((fetchRequests[0].body.input as Record<string, unknown>).conversationId, 'conv-alice-1');

  // Trying to deliver to a different owner (bob) MUST be rejected before any HTTP call!
  await assert.rejects(
    activities.deliverDelegationResult({
      runId: 'wf-deliver-1/run-1',
      owner: 'user:default/bob',
      delivery: { conversationId: 'conv-bob-1' },
      result: { ...finalResult, owner: 'user:default/bob' },
    }),
    /does not match delegation owner/,
  );
  assert.equal(fetchRequests.length, 1);

  // If the exchanged Backstage JWT has a different `sub`, MUST be rejected before invoking the action!
  tokenSubToMint = 'user:default/mallory';
  await assert.rejects(
    activities.deliverDelegationResult({
      runId: 'wf-deliver-1/run-1',
      owner: 'user:default/alice',
      delivery: { conversationId: 'conv-alice-1' },
      result: finalResult,
    }),
    /exchanged user token subject/,
  );
  assert.equal(fetchRequests.length, 1);

  // Action returning `{ isError: true }` on HTTP 200 MUST be treated as failure.
  tokenSubToMint = 'user:default/alice';
  const errActivities = createDelegationActivities({
    runStore: stores.runs,
    exchange,
    config: parseDelegationConfig({ DELEGATION_BACKSTAGE_BASE_URL: 'http://backstage.internal:7007' }),
    fetchImpl: (async () => new Response(JSON.stringify({ isError: true }), { status: 200 })) as typeof fetch,
  });
  await assert.rejects(
    errActivities.deliverDelegationResult({
      runId: 'wf-deliver-1/run-1',
      owner: 'user:default/alice',
      delivery: { conversationId: 'conv-alice-1' },
      result: finalResult,
    }),
    /isError=true/,
  );

  await stores.close();
});

test('runtime JSON Schema contract validator checks code-agent and delegation contracts', () => {
  const repoRoot = join(__dirname, '..', '..', '..', '..');
  const codeAgentContract = JSON.parse(
    readFileSync(join(repoRoot, 'contracts', 'code-agent.contract.json'), 'utf8'),
  ) as WorkflowContract;
  const delegationContract = JSON.parse(
    readFileSync(join(repoRoot, 'contracts', 'delegation.contract.json'), 'utf8'),
  ) as WorkflowContract;

  const codeAgentOp = resolveContractOperation(codeAgentContract, 'execute');
  assert.equal(
    validateJsonSchema(codeAgentOp.inputSchema!, {
      role: 'researcher',
      workspaceKey: 'alice',
      repo: 'org/app',
      baseBranch: 'main',
      spec: 'analyze routing',
    }).valid,
    true,
  );
  const badCodeAgent = validateJsonSchema(codeAgentOp.inputSchema!, {
    role: 'invalid-role',
    workspaceKey: 'BAD_KEY',
    repo: 'org/app',
    baseBranch: 'main',
    spec: 'x',
    extraField: true,
  });
  assert.equal(badCodeAgent.valid, false);

  const delegationOp = resolveContractOperation(delegationContract);
  assert.equal(
    validateJsonSchema(delegationOp.inputSchema!, {
      owner: 'user:default/alice',
      workspaceKey: 'alice',
      brief: { instructions: 'run checks' },
      steps: [{ id: 's1', title: 'step 1', kind: 'agent', instructions: 'do work' }],
    }).valid,
    true,
  );
  const badDelegation = validateJsonSchema(delegationOp.inputSchema!, {
    owner: 'user:default/alice',
    workspaceKey: 'alice',
    brief: { instructions: 'run checks' },
    steps: [],
  });
  assert.equal(badDelegation.valid, false);
});

test('parseDelegationConfig validates URLs and concurrency bounds', () => {
  const def = parseDelegationConfig({});
  assert.equal(def.resultPluginId, 'ai-chat');
  assert.equal(def.resultActionId, 'deliver-delegation-result');
  assert.equal(def.maxConcurrentPerUser, 2);

  const full = parseDelegationConfig({
    DELEGATION_BACKSTAGE_BASE_URL: 'https://backstage.example.com/',
    DELEGATION_MAX_CONCURRENT_PER_USER: '4',
  });
  assert.equal(full.backstageBaseUrl, 'https://backstage.example.com');
  assert.equal(full.backstageAuthUrl, 'https://backstage.example.com/api/auth/keycloak-bearer/refresh');
  assert.equal(full.maxConcurrentPerUser, 4);

  assert.throws(() => parseDelegationConfig({ DELEGATION_BACKSTAGE_BASE_URL: 'ftp://bad' }), /http\(s\) URL/);
  assert.throws(() => parseDelegationConfig({ DELEGATION_MAX_CONCURRENT_PER_USER: '0' }), /integer between 1 and 20/);
});
