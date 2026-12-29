import { strict as assert } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveContractOperation, validateJsonSchema } from '../../domain/contracts/contractValidator';
import { parseCodeAgentMaxTokensPerAttempt, parseDelegationCeilings } from '../env-config/delegationEnv';
import { createVerifyGrantActivity } from './grantAndKey';
import { normalizeDelegationLimits } from '../../domain/delegation/types';
import type { DelegationFinalResult, WorkflowContract } from '../../domain/delegation/types';
import {
  createDelegationActivities,
  createDelegationAddStepHandler,
  parseDelegationConfig,
} from './delegation';
import { McpGateway } from '../mcp/gateway';
import { decryptTicket, encryptTicket, readJwtSub } from '../token-exchange/ticket';
import { TokenExchangeService, type TokenExchangeAdapter } from '../token-exchange/tokenExchangeService';
import { LlmProxy } from '../http/orchestratorHttpServer';
import { createMemoryOrchestratorStores } from '../store-memory/memoryStores';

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
  let customBackstageToken: string | undefined;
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
        token: customBackstageToken ?? fakeJwt({ sub: tokenSubToMint, scope: 'backstage-actions:write' }),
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

  // If the exchanged Backstage token is non-JWT, MUST be rejected as non-retryable DelegationOwnerMismatch!
  tokenSubToMint = 'user:default/alice';
  customBackstageToken = 'opaque-non-jwt-token';
  await assert.rejects(
    activities.deliverDelegationResult({
      runId: 'wf-deliver-1/run-1',
      owner: 'user:default/alice',
      delivery: { conversationId: 'conv-alice-1' },
      result: finalResult,
    }),
    (err: unknown) => {
      assert.equal((err as { type?: string }).type, 'DelegationOwnerMismatch');
      assert.equal((err as { nonRetryable?: boolean }).nonRetryable, true);
      return true;
    },
  );
  assert.equal(fetchRequests.length, 1);

  // If the exchanged Backstage JWT lacks a `sub` claim, MUST be rejected as non-retryable DelegationOwnerMismatch!
  customBackstageToken = fakeJwt({ scope: 'backstage-actions:write' });
  await assert.rejects(
    activities.deliverDelegationResult({
      runId: 'wf-deliver-1/run-1',
      owner: 'user:default/alice',
      delivery: { conversationId: 'conv-alice-1' },
      result: finalResult,
    }),
    (err: unknown) => {
      assert.equal((err as { type?: string }).type, 'DelegationOwnerMismatch');
      assert.equal((err as { nonRetryable?: boolean }).nonRetryable, true);
      return true;
    },
  );
  assert.equal(fetchRequests.length, 1);
  customBackstageToken = undefined;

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
  const repoRoot = join(__dirname, '..', '..', '..', '..', '..');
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

test('parseDelegationCeilings reads positive integers and "unlimited"', () => {
  assert.equal(parseDelegationCeilings({}), undefined);
  assert.equal(parseDelegationCeilings({ DELEGATION_MAX_TOKENS: ' ' }), undefined);
  assert.deepEqual(
    parseDelegationCeilings({ DELEGATION_MAX_TOKENS: '2000000', DELEGATION_MAX_EXECUTION_SECONDS: '60' }),
    { maxTokens: 2_000_000, maxExecutionMs: 60_000 },
  );
  assert.deepEqual(parseDelegationCeilings({ DELEGATION_MAX_STEPS: 'unlimited' }), { maxSteps: 'unlimited' });
  for (const bad of ['0', '-1', '1.5', 'none']) {
    assert.throws(() => parseDelegationCeilings({ DELEGATION_MAX_TOOL_CALLS: bad }), /DELEGATION_MAX_TOOL_CALLS must be/);
  }
});

test('CODE_AGENT_MAX_TOKENS_PER_ATTEMPT: verifyGrant returns it only when set, and a bad value stops the startup', async () => {
  const read = (value?: string) => parseCodeAgentMaxTokensPerAttempt({ CODE_AGENT_MAX_TOKENS_PER_ATTEMPT: value });
  assert.equal(read(undefined), undefined);
  assert.equal(read(' '), undefined);
  assert.equal(read('500000'), 500_000);
  assert.equal(read('unlimited'), 'unlimited');
  for (const bad of ['0', '-1', '1.5', 'none']) {
    assert.throws(() => read(bad), /CODE_AGENT_MAX_TOKENS_PER_ATTEMPT must be/);
  }

  const verifyGrant = (env: NodeJS.ProcessEnv) =>
    createVerifyGrantActivity({
      grantVerifier: { verify: async () => ({ verified: false }) },
      internalChildGrantPrefix: 'internal:',
      verifyInternalChildGrant: async () => ({ verified: false }),
      env,
    });
  const args = { workflowId: 'wf', runId: 'run' };
  assert.deepEqual(await verifyGrant({})(args), { verified: false });
  assert.deepEqual(await verifyGrant({ CODE_AGENT_MAX_TOKENS_PER_ATTEMPT: 'unlimited' })(args), {
    verified: false,
    codeAgentMaxTokensPerAttempt: 'unlimited',
  });
  assert.throws(() => verifyGrant({ CODE_AGENT_MAX_TOKENS_PER_ATTEMPT: '0' }), /CODE_AGENT_MAX_TOKENS_PER_ATTEMPT/);
});

test('normalizeDelegationLimits: a ceiling is also the default, and "unlimited" stops at the ceiling', () => {
  const defaults = normalizeDelegationLimits();
  assert.equal(defaults.maxTokens, 500_000);
  assert.deepEqual(normalizeDelegationLimits({ maxTokens: 'unlimited', maxSteps: 'unlimited' }), defaults);

  const raised = { maxTokens: 'unlimited', maxExecutionMs: 'unlimited', maxToolCalls: 100 } as const;
  const limits = normalizeDelegationLimits({ maxToolCalls: 'unlimited' }, raised);
  assert.equal(limits.maxTokens, 2_147_483_647);
  assert.equal(limits.maxExecutionMs, 365 * 24 * 60 * 60 * 1000);
  assert.equal(limits.maxToolCalls, 100);
  assert.equal(limits.maxSteps, 10);
  assert.equal(normalizeDelegationLimits({ maxTokens: 700_000 }, raised).maxTokens, 700_000);
});

test('deliverDelegationResult rejects backstageBaseUrl / backstageAuthUrl overrides from workflow input', async () => {
  const stores = createMemoryOrchestratorStores();
  let fetchCalled = false;
  const activities = createDelegationActivities({
    runStore: stores.runs,
    config: parseDelegationConfig({ DELEGATION_BACKSTAGE_BASE_URL: 'http://backstage.internal:7007' }),
    fetchImpl: (async () => {
      fetchCalled = true;
      return new Response(JSON.stringify({ output: { ok: true } }), { status: 200 });
    }) as typeof fetch,
  });

  const finalResult: DelegationFinalResult = {
    delegationId: 'wf-override-1',
    owner: 'user:default/alice',
    status: 'completed',
    summary: 'done',
    steps: [],
    usedTokens: 10,
    toolCalls: 0,
    executionMs: 100,
    circuitBreakerTripped: false,
  };

  await assert.rejects(
    activities.deliverDelegationResult({
      runId: 'wf-override-1/r1',
      owner: 'user:default/alice',
      delivery: { conversationId: 'c1', backstageBaseUrl: 'http://evil.example' } as unknown as { conversationId: string },
      result: finalResult,
    }),
    /cannot override orchestrator backstageBaseUrl/,
  );
  await assert.rejects(
    activities.deliverDelegationResult({
      runId: 'wf-override-1/r1',
      owner: 'user:default/alice',
      delivery: { conversationId: 'c1', backstageAuthUrl: 'http://evil.example/refresh' } as unknown as { conversationId: string },
      result: finalResult,
    }),
    /cannot override orchestrator backstageBaseUrl/,
  );
  assert.equal(fetchCalled, false);
  await stores.close();
});

test('prepareChildDelegation mints single-use child-bound internal grant and re-encrypted child JWE ticket', async () => {
  const stores = createMemoryOrchestratorStores();
  const exchange = new TokenExchangeService({
    config: { key: KEY, refreshIntervalMs: 60_000, ticketLifetimeSeconds: 300 },
    adapter: {
      async refreshToken() {
        throw new Error('unused');
      },
      async exchangeToken() {
        throw new Error('unused');
      },
      async revokeToken() {},
    },
    runs: stores.runs,
  });
  const activities = createDelegationActivities({
    runStore: stores.runs,
    exchange,
    jtiStore: stores.jtis,
  });

  const parentTicket = makeTicket({
    workflowId: 'wf-parent-1',
    requestedBy: 'user:default/alice',
    refreshToken: 'SECRET_PARENT_RT',
  });
  await activities.acceptDelegationAuth({
    runId: 'wf-parent-1/r1',
    workflowId: 'wf-parent-1',
    verified: true,
    owner: 'user:default/alice',
    ticket: parentTicket,
    maxTokens: 100_000,
    ttlSeconds: 3600,
  });

  const prepared = await activities.prepareChildDelegation({
    parentRunId: 'wf-parent-1/r1',
    childWorkflowId: 'wf-parent-1/step-1-code',
    owner: 'user:default/alice',
    approvedBy: 'user:default/alice',
    verified: true,
  });
  assert.ok(prepared.grant && prepared.grant.startsWith('internal-child-v1.'));
  assert.ok(prepared.ticket && prepared.ticket !== parentTicket);

  // Child ticket decrypts with child workflowId and preserves refresh token.
  const opened = decryptTicket(KEY, prepared.ticket);
  assert.equal(opened.header.workflowId, 'wf-parent-1/step-1-code');
  assert.equal(opened.header.requestedBy, 'user:default/alice');
  assert.equal(opened.payload.refreshToken, 'SECRET_PARENT_RT');

  // Wrong workflowId is rejected.
  await assert.rejects(
    activities._verifyInternalChildGrant({
      grant: prepared.grant,
      workflowId: 'wf-other-child',
      runId: 'child-run-1',
    }),
    /child workflowId mismatch/,
  );

  // Matching child workflowId succeeds once...
  const verified = await activities._verifyInternalChildGrant({
    grant: prepared.grant,
    workflowId: 'wf-parent-1/step-1-code',
    runId: 'child-run-1',
  });
  assert.equal(verified.verified, true);
  assert.equal(verified.requestedBy, 'user:default/alice');

  // ...and replaying the same child grant is rejected!
  await assert.rejects(
    activities._verifyInternalChildGrant({
      grant: prepared.grant,
      workflowId: 'wf-parent-1/step-1-code',
      runId: 'child-run-2',
    }),
    /grant: replay/,
  );

  await stores.close();
});

test('extendDelegationRunExpiry keeps runStore row and encrypted ticket alive past 27h under sweepExpired', async () => {
  let fakeNow = 1_700_000_000_000;
  const stores = createMemoryOrchestratorStores({ now: () => fakeNow });
  const exchange = new TokenExchangeService({
    config: { key: KEY, refreshIntervalMs: 60_000, ticketLifetimeSeconds: 300 },
    adapter: {
      async refreshToken() {
        throw new Error('unused');
      },
      async exchangeToken() {
        throw new Error('unused');
      },
      async revokeToken() {},
    },
    runs: stores.runs,
    now: () => fakeNow,
  });
  const activities = createDelegationActivities({
    runStore: stores.runs,
    exchange,
    now: () => fakeNow,
  });

  const ticket = makeTicket({
    workflowId: 'wf-ttl-1',
    requestedBy: 'user:default/alice',
    refreshToken: 'SECRET_LONG_WAIT_RT',
    exp: Math.floor(fakeNow / 1000) + 48 * 3600,
  });
  await activities.acceptDelegationAuth({
    runId: 'wf-ttl-1/r1',
    workflowId: 'wf-ttl-1',
    verified: true,
    owner: 'user:default/alice',
    ticket,
    maxTokens: 100_000,
    ttlSeconds: 26 * 3600,
  });

  // 7h in quota queue, then enter 24h approval wait and extend expiry.
  fakeNow += 7 * 3600_000;
  await activities.extendDelegationRunExpiry({ runId: 'wf-ttl-1/r1', ttlSeconds: 27 * 3600 });

  // 20h into approval wait (27h total > original 26h TTL): sweepExpired must NOT delete the run!
  fakeNow += 20 * 3600_000;
  await stores.sweepExpired();
  const row = await stores.runs.find('wf-ttl-1/r1');
  assert.ok(row, 'run row must survive 7h queue + 20h approval wait');
  assert.equal(row.extra.ticket, ticket);

  await stores.close();
});

test('McpGateway enforces extra.runMaxCalls in real time mid-step', async () => {
  const stores = createMemoryOrchestratorStores();
  const runId = 'wf-mcp-cap/r1';
  await stores.runs.register({
    runId,
    trigger: 'user',
    initiator: 'user:default/alice',
    verified: true,
    upstreams: ['stub'],
    maxTokens: 100_000,
    ttlMs: 3600_000,
  });
  await stores.runs.lockRun(runId, async rec => ({
    result: undefined,
    update: { extra: { ...(rec?.extra ?? {}), runMaxCalls: 3 } },
  }));

  const gateway = new McpGateway({
    config: {
      access: { default: 'all', unverified: [] },
      limits: { maxCallsPerRun: 100, maxRunBytes: 1_000_000, maxResponseBytes: 100_000, timeoutMs: 5000 },
      upstreams: [
        {
          name: 'stub',
          url: 'http://upstream.test/mcp',
          auth: { type: 'none' },
          tools: ['ping'],
          writeTools: [],
          writeApproval: 'off',
          limits: { maxCallsPerRun: 100, maxRunBytes: 1_000_000, timeoutMs: 5000, maxResponseBytes: 100_000 },
        },
      ],
    },
    runs: {
      async get(id) {
        const rec = await stores.runs.find(id, { includeExpired: true });
        if (!rec) return undefined;
        return { initiator: rec.initiator, verified: rec.verified, trigger: rec.trigger, upstreams: rec.upstreams };
      },
    },
    calls: stores.mcpCalls,
    runStore: stores.runs,
    fetchImpl: (async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
      if (req.method === 'tools/list') {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'pong' }], isError: false } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch,
  });

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void gateway.handle(req, res, {
      async authenticate() {
        return { key: 'rk-cap', runId, expiresAt: Date.now() + 60_000, maxTokens: 100_000, used: 0, revoked: false };
      },
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const url = `http://127.0.0.1:${addr.port}/mcp`;

  try {
    const callPing = async (id: number) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer rk-cap' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'stub__ping', arguments: {} },
        }),
      });
      return (await res.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    };

    for (let i = 1; i <= 3; i++) {
      const ok = await callPing(i);
      assert.equal(ok.result.isError, false, `call ${i} should succeed`);
    }
    const fourth = await callPing(4);
    assert.equal(fourth.result.isError, true, 'call 4 must be rejected in real time');
    assert.match(fourth.result.content[0].text, /Call limit of 3 per run reached/);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await stores.close();
  }
});

function parseSimpleYamlDoc(text: string): unknown {
  const lines = text
    .split(/\r?\n/)
    .map(raw => raw.replace(/\s+$/, ''))
    .filter(line => line.trim() !== '' && !line.trim().startsWith('#'));

  const parseScalar = (raw: string): unknown => {
    const s = raw.trim();
    if (s === '{}') return {};
    if (s === '[]') return [];
    if (s.startsWith('[') && s.endsWith(']')) {
      const inner = s.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(',').map(part => parseScalar(part));
    }
    if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
      return s.slice(1, -1);
    }
    if (s === 'true') return true;
    if (s === 'false') return false;
    if (s === 'null') return null;
    if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    return s;
  };

  const indentOf = (line: string): number => line.length - line.trimStart().length;

  const parseBlock = (start: number, minIndent: number): { value: unknown; next: number } => {
    if (start >= lines.length) return { value: {}, next: start };
    const firstTrim = lines[start].trimStart();
    if (firstTrim.startsWith('- ')) {
      const arr: unknown[] = [];
      let i = start;
      while (i < lines.length) {
        const ind = indentOf(lines[i]);
        if (ind < minIndent) break;
        const trimmed = lines[i].trimStart();
        if (!trimmed.startsWith('- ')) break;
        const rest = trimmed.slice(2);
        const colonIdx = findKeyColon(rest);
        if (colonIdx > 0) {
          const obj: Record<string, unknown> = {};
          const k = rest.slice(0, colonIdx).trim();
          const v = rest.slice(colonIdx + 1).trim();
          const itemIndent = ind + 2;
          if (v) {
            obj[k] = parseScalar(v);
            i += 1;
          } else {
            const sub = parseBlock(i + 1, itemIndent + 1);
            obj[k] = sub.value;
            i = sub.next;
          }
          while (i < lines.length && indentOf(lines[i]) >= itemIndent) {
            const subLine = lines[i];
            const subInd = indentOf(subLine);
            if (subInd === ind && subLine.trimStart().startsWith('- ')) break;
            const subTrim = subLine.trimStart();
            const c = findKeyColon(subTrim);
            if (c < 0) break;
            const sk = subTrim.slice(0, c).trim();
            const sv = subTrim.slice(c + 1).trim();
            if (sv) {
              obj[sk] = parseScalar(sv);
              i += 1;
            } else {
              const sub = parseBlock(i + 1, subInd + 1);
              obj[sk] = sub.value;
              i = sub.next;
            }
          }
          arr.push(obj);
        } else {
          arr.push(parseScalar(rest));
          i += 1;
        }
      }
      return { value: arr, next: i };
    }

    const obj: Record<string, unknown> = {};
    let i = start;
    while (i < lines.length) {
      const ind = indentOf(lines[i]);
      if (ind < minIndent) break;
      const trimmed = lines[i].trimStart();
      const c = findKeyColon(trimmed);
      if (c < 0) break;
      const k = trimmed.slice(0, c).trim();
      const v = trimmed.slice(c + 1).trim();
      if (v) {
        obj[k] = parseScalar(v);
        i += 1;
      } else {
        const sub = parseBlock(i + 1, ind + 1);
        obj[k] = sub.value;
        i = sub.next;
      }
    }
    return { value: obj, next: i };
  };

  const findKeyColon = (s: string): number => {
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle) inDouble = !inDouble;
      else if (ch === ':' && !inSingle && !inDouble && (i === s.length - 1 || s[i + 1] === ' ')) {
        return i;
      }
    }
    return -1;
  };

  return parseBlock(0, 0).value;
}

test('examples/backstage/entities.yaml contracts stay aligned with contracts/*.contract.json and dist excludes test workflows', () => {
  const repoRoot = join(__dirname, '..', '..', '..', '..', '..');
  const codeAgentJson = JSON.parse(
    readFileSync(join(repoRoot, 'contracts', 'code-agent.contract.json'), 'utf8'),
  ) as Record<string, unknown>;
  const delegationJson = JSON.parse(
    readFileSync(join(repoRoot, 'contracts', 'delegation.contract.json'), 'utf8'),
  ) as Record<string, unknown>;

  // Unused fields must not be present in delegation contract.
  const delegationText = JSON.stringify(delegationJson);
  assert.equal(delegationText.includes('denyTools'), false);
  assert.equal(delegationText.includes('backstageBaseUrl'), false);
  assert.equal(delegationText.includes('backstageAuthUrl'), false);

  const entitiesRaw = readFileSync(join(repoRoot, 'examples', 'backstage', 'entities.yaml'), 'utf8');
  const docs = entitiesRaw
    .split(/^---\s*$/m)
    .map(chunk => chunk.trim())
    .filter(Boolean)
    .map(chunk => parseSimpleYamlDoc(chunk) as { kind?: string; metadata?: { name?: string }; spec?: { contract?: unknown } });

  const codeAgentEntity = docs.find(d => d.kind === 'TemporalWorkflow' && d.metadata?.name === 'code-agent');
  const delegationEntity = docs.find(d => d.kind === 'TemporalWorkflow' && d.metadata?.name === 'delegation');
  assert.ok(codeAgentEntity?.spec?.contract, 'code-agent entity must define spec.contract');
  assert.ok(delegationEntity?.spec?.contract, 'delegation entity must define spec.contract');
  assert.deepEqual(codeAgentEntity.spec.contract, codeAgentJson);
  assert.deepEqual(delegationEntity.spec.contract, delegationJson);

  // Test workflow helpers must live outside src/ and never ship into dist/.
  assert.equal(existsSync(join(repoRoot, 'packages', 'core', 'dist', 'delegation.testWorkflows.js')), false);
});

test('delegation addStep caller resolves workflow targets from confirmed plan/catalog, blocks spoofing & delegationWorkflow, and enforces 403/401 auth', async () => {
  const stores = createMemoryOrchestratorStores();
  const forwarded: Array<{ workflowId: string; step: Record<string, unknown> }> = [];
  const confirmedTarget = {
    entityRef: 'temporalworkflow:default/code-agent',
    workflowType: 'codeAgentWorkflow',
    taskQueue: 'code-agent',
    operation: 'execute',
    passWorkspaceLease: true,
  };
  const catalogTarget = {
    entityRef: 'temporalworkflow:default/lint-check',
    workflowType: 'lintCheckWorkflow',
    taskQueue: 'lint-queue',
  };

  const handler = createDelegationAddStepHandler({
    runStore: stores.runs,
    quotaClient: {
      async signalWithStartRequest() {},
      async signalRelease() {},
      async signalCancel() {},
      async executeAddStep(args) {
        forwarded.push({ workflowId: args.workflowId, step: args.step as unknown as Record<string, unknown> });
        return { accepted: true, stepId: args.step.id, totalSteps: forwarded.length + 1 };
      },
    },
    resolveTarget(entityRef) {
      if (entityRef === 'temporalworkflow:default/lint-check') return catalogTarget;
      if (entityRef === 'temporalworkflow:default/nested-delegation') {
        return {
          entityRef,
          workflowType: 'delegationWorkflow',
          taskQueue: 'code-agent',
        };
      }
      return undefined;
    },
  });

  // Register a delegation run AND a regular non-delegation run.
  await stores.runs.register({
    runId: 'wf-del/r1',
    trigger: 'user',
    initiator: 'user:default/alice',
    verified: true,
    upstreams: [],
    maxTokens: 100_000,
    ttlMs: 3600_000,
  });
  await stores.runs.lockRun('wf-del/r1', async rec => ({
    result: undefined,
    update: {
      extra: {
        ...(rec?.extra ?? {}),
        delegationWorkflowId: 'wf-del',
        delegationAllowedTargets: {
          'temporalworkflow:default/code-agent': confirmedTarget,
        },
      },
    },
  }));

  await stores.runs.register({
    runId: 'wf-regular/r1',
    trigger: 'user',
    initiator: 'user:default/alice',
    verified: true,
    upstreams: [],
    maxTokens: 100_000,
    ttlMs: 3600_000,
  });

  const proxy = new LlmProxy({
    upstreamBaseUrl: 'http://127.0.0.1:1/v1',
    upstreamKey: 'test-key',
    model: 'test-model',
    runKeyStore: stores.runKeys,
    delegationAddStep: handler,
  });
  const port = await proxy.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const delKey = await proxy.issue('wf-del/r1', 60_000, 100_000);
    const regularKey = await proxy.issue('wf-regular/r1', 60_000, 100_000);
    const revokedKey = await proxy.issue('wf-del/r2', 60_000, 100_000);
    await proxy.revoke('wf-del/r2');

    const postStep = (key: string, step: Record<string, unknown>) =>
      fetch(`${baseUrl}/delegation/steps`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ step }),
      });

    // 1. Non-delegation run key -> 403 Forbidden.
    const nonDelRes = await postStep(regularKey, {
      id: 's-non-del',
      title: 'Not allowed',
      kind: 'agent',
      entityRef: 'temporalworkflow:default/code-agent',
      dod: 'done',
      instructions: 'work',
    });
    assert.equal(nonDelRes.status, 403);

    // 2. Revoked key -> 401 Unauthorized.
    const revokedRes = await postStep(revokedKey, {
      id: 's-revoked',
      title: 'Revoked',
      kind: 'agent',
      entityRef: 'temporalworkflow:default/code-agent',
      dod: 'done',
      instructions: 'work',
    });
    assert.equal(revokedRes.status, 401);

    // 3. Allowed entityRef with omitted target -> resolved from confirmed plan!
    const okConfirmed = await postStep(delKey, {
      id: 's-confirmed',
      title: 'Confirmed target',
      kind: 'workflow',
      entityRef: 'temporalworkflow:default/code-agent',
      dod: 'done',
      input: { role: 'researcher', workspaceKey: 'alice', spec: 'check' },
    });
    assert.equal(okConfirmed.status, 200);
    assert.deepEqual(forwarded[0].step.target, confirmedTarget);

    // 4. Spoofed target.workflowType under allowed entityRef -> 400 rejected!
    const spoofed = await postStep(delKey, {
      id: 's-spoof',
      title: 'Spoofed workflowType',
      kind: 'workflow',
      entityRef: 'temporalworkflow:default/code-agent',
      dod: 'done',
      target: {
        entityRef: 'temporalworkflow:default/code-agent',
        workflowType: 'prodDeployWorkflow',
        taskQueue: 'prod',
      },
      input: {},
    });
    assert.equal(spoofed.status, 400);

    // 5. Attempting to target delegationWorkflow (directly or via catalog) -> 400 rejected!
    const nestedDirect = await postStep(delKey, {
      id: 's-nested-1',
      title: 'Nested direct',
      kind: 'workflow',
      entityRef: 'temporalworkflow:default/code-agent',
      dod: 'done',
      target: {
        entityRef: 'temporalworkflow:default/code-agent',
        workflowType: 'delegationWorkflow',
        taskQueue: 'code-agent',
      },
      input: { quota: { exempt: true } },
    });
    assert.equal(nestedDirect.status, 400);

    const nestedCatalog = await postStep(delKey, {
      id: 's-nested-2',
      title: 'Nested catalog',
      kind: 'workflow',
      entityRef: 'temporalworkflow:default/nested-delegation',
      dod: 'done',
      input: { quota: { exempt: true } },
    });
    assert.equal(nestedCatalog.status, 400);

    // 6. Entity not present in confirmed plan or catalog -> 400 rejected!
    const unknown = await postStep(delKey, {
      id: 's-unknown',
      title: 'Unknown entity',
      kind: 'workflow',
      entityRef: 'temporalworkflow:default/unapproved',
      dod: 'done',
      input: {},
    });
    assert.equal(unknown.status, 400);

    // 7. Entity resolved from catalog (non-delegationWorkflow) -> 200 accepted with catalog target!
    const okCatalog = await postStep(delKey, {
      id: 's-catalog',
      title: 'Catalog target',
      kind: 'workflow',
      entityRef: 'temporalworkflow:default/lint-check',
      dod: 'lint passes',
      input: { branch: 'main' },
    });
    assert.equal(okCatalog.status, 200);
    assert.equal(forwarded.length, 2);
    assert.deepEqual(forwarded[1].step.target, catalogTarget);
  } finally {
    await proxy.close();
    await stores.close();
  }
});

test('createDelegationActivities reads options.env for multi-replica internal child grant secret derivation', async () => {
  const stores = createMemoryOrchestratorStores();
  const replicaEnv = { ASYNC_TASK_GRANT_SECRET: 'shared-options-env-secret-123' };
  const replicaA = createDelegationActivities({ runStore: stores.runs, jtiStore: stores.jtis, env: replicaEnv });
  const replicaB = createDelegationActivities({ runStore: stores.runs, jtiStore: stores.jtis, env: replicaEnv });

  const prepared = await replicaA.prepareChildDelegation({
    parentRunId: 'wf-multi/r1',
    childWorkflowId: 'wf-multi/step-1-code',
    owner: 'user:default/alice',
    verified: true,
  });
  assert.ok(prepared.grant);

  const verified = await replicaB._verifyInternalChildGrant({
    grant: prepared.grant,
    workflowId: 'wf-multi/step-1-code',
    runId: 'child-r1',
  });
  assert.equal(verified.verified, true);
  assert.equal(verified.requestedBy, 'user:default/alice');
  await stores.close();
});
