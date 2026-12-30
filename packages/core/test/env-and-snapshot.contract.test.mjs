import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { loadKeycloakTokenExchangeConfig } from '@temporal-code-agent/auth-keycloak';
import {
  parseLlmConfig,
  parseMaxPatchBytes,
  parseSandboxShard,
  parseSnapshotMaxBytes,
  parseUpsertSearchAttributes,
  repoMemoryEnabled,
} from '@temporal-code-agent/core/config';
import { parseDelegationConfig } from '@temporal-code-agent/core/delegationActivities';
import {
  normalizeDelegationLimits,
  resolvePlanExpiresAt,
} from '@temporal-code-agent/core/delegationTypes';
import {
  DEFAULT_GRANT_ACTION,
  DEFAULT_GRANT_AUDIENCE,
  createGrantVerifierFromEnv,
} from '@temporal-code-agent/core/grant';
import { startOrchestrator } from '@temporal-code-agent/core/main';
import { loadCoreTokenExchangeConfig } from '@temporal-code-agent/core/tokenExchange';
import { parseWorkspaceConfig } from '@temporal-code-agent/core/workspace';
import {
  Connection,
  NativeConnection,
  Worker,
  coreReferenceRepoDirName,
  parseMcpGatewayConfig,
  sandboxReferenceRepoDirName,
  unpackWorkspaceSnapshot,
} from './contractHarness.mjs';

test('environment variable parser defaults match hardcoded literal contract', async () => {
  assert.equal(parseSandboxShard(undefined), 0);
  assert.equal(parseMaxPatchBytes(undefined), 20_971_520);
  assert.equal(parseSnapshotMaxBytes({}), 20_971_520);
  assert.equal(parseUpsertSearchAttributes(undefined), true);
  assert.equal(repoMemoryEnabled({}), false);

  assert.deepEqual(
    parseLlmConfig({
      LLM_BASE_URL: 'https://llm.example.com/v1',
      LLM_API_KEY: 'sk-1',
      LLM_MODEL: 'm-1',
    }),
    {
      baseUrl: 'https://llm.example.com/v1',
      apiKey: 'sk-1',
      model: 'm-1',
    },
  );

  const oauthLlm = parseLlmConfig({
    LLM_BASE_URL: 'https://llm.example.com/v1',
    LLM_MODEL: 'm-1',
    LLM_OAUTH_TOKEN_URL: 'https://idp.example.com/token',
    LLM_OAUTH_CLIENT_ID: 'client-1',
    LLM_OAUTH_CLIENT_SECRET: 'secret-1',
  });
  assert.equal(oauthLlm.oauth?.refreshSkewSeconds, 60);

  assert.deepEqual(parseWorkspaceConfig({}), {
    idleTtlMs: 604_800_000,
    maxLifetimeMs: 2_592_000_000,
    tombstoneTtlMs: 2_592_000_000,
    leaseTtlMs: 120_000,
    leaseHeartbeatMs: 30_000,
    maxSnapshotBytes: 20_971_520,
  });

  assert.deepEqual(parseDelegationConfig({}), {
    resultPluginId: 'ai-chat',
    resultActionId: 'deliver-delegation-result',
    maxConcurrentPerUser: 2,
  });

  assert.deepEqual(normalizeDelegationLimits(undefined), {
    maxSteps: 10,
    maxToolCalls: 40,
    maxTokens: 500_000,
    maxExecutionMs: 7_200_000,
    approvalTimeoutMs: 86_400_000,
    circuitBreakerThreshold: 3,
    denyEntities: [],
  });
  assert.equal(
    resolvePlanExpiresAt(
      { owner: 'u', workspaceKey: 'w', brief: { instructions: 'i' }, steps: [] },
      1_000,
    ),
    1_000 + 28_800_000,
  );

  const { config: mcpConfig } = parseMcpGatewayConfig({ upstreams: [] });
  assert.deepEqual(mcpConfig.limits, {
    maxCallsPerRun: 30,
    maxResponseBytes: 16_384,
    maxRunBytes: 262_144,
    timeoutMs: 10_000,
  });

  assert.equal(loadCoreTokenExchangeConfig({}), undefined);
  assert.equal(loadKeycloakTokenExchangeConfig({}), undefined);
  const exchangeConfig = loadCoreTokenExchangeConfig({
    TOKEN_EXCHANGE_ENABLED: 'true',
    TOKEN_EXCHANGE_KEY: Buffer.alloc(32, 1).toString('base64'),
  });
  assert.equal(exchangeConfig?.refreshIntervalMs, 600_000);
  assert.equal(exchangeConfig?.ticketLifetimeSeconds, 300);

  assert.equal(DEFAULT_GRANT_AUDIENCE, 'code-agent-worker');
  assert.equal(DEFAULT_GRANT_ACTION, 'temporal:start-workflow');
  const defaultVerifier = await createGrantVerifierFromEnv({});
  await assert.rejects(
    () => defaultVerifier.verify({ workflowId: 'wf-1', runId: 'r-1' }),
    error => {
      assert.equal(error?.nonRetryable, true);
      assert.equal(error?.type, 'InvalidGrant');
      return true;
    },
  );
});

test('startOrchestrator applies runtime default env vars including LLM_PUBLIC_URL and MCP_PUBLIC_URL', async () => {
  const origNativeConnect = NativeConnection.connect;
  const origClientConnect = Connection.connect;
  const origWorkerCreate = Worker.create;

  let capturedNativeConnectOpts;
  let capturedClientConnectOpts;
  let capturedWorkerOpts;
  let clientClosed = false;

  NativeConnection.connect = async opts => {
    capturedNativeConnectOpts = opts;
    return {
      workflowService: {
        describeTaskQueue: async () => ({ pollers: [] }),
      },
    };
  };
  Connection.connect = async opts => {
    capturedClientConnectOpts = opts;
    return {
      close: async () => {
        clientClosed = true;
      },
    };
  };
  Worker.create = async opts => {
    capturedWorkerOpts = opts;
    return {
      run: async () => {
        // Exit immediately so startOrchestrator runs its finally cleanup.
      },
    };
  };

  const prevRepoAccess = process.env.REPO_ACCESS_ENABLED;
  process.env.REPO_ACCESS_ENABLED = 'true';
  try {
    await startOrchestrator({
      env: {
        LLM_BASE_URL: 'https://llm.example.com/v1',
        LLM_API_KEY: 'sk-test',
        LLM_MODEL: 'gpt-test',
        PROXY_PORT: '0',
        REPO_ACCESS_ENABLED: 'true',
        SANDBOX_AUTH_SECRET: 'sandbox-secret-for-tests-0123456789',
      },
      workflowsPath: '/tmp/unused.js',
    });

    assert.equal(capturedNativeConnectOpts?.address, 'localhost:7233');
    assert.equal(capturedClientConnectOpts?.address, 'localhost:7233');
    assert.equal(capturedWorkerOpts?.namespace, 'default');
    assert.equal(capturedWorkerOpts?.taskQueue, 'code-agent');

    const issued = await capturedWorkerOpts.activities.issueRunKey({
      runId: 'wf-env/r1',
      ttlSeconds: 60,
      maxTokens: 500,
      mcp: { verified: false },
    });
    assert.equal(typeof issued.key, 'string');
    assert.equal(issued.baseUrl, 'http://orchestrator:8080/v1');
    assert.equal(issued.mcpUrl, 'http://orchestrator:8080/mcp');
    assert.equal(clientClosed, true);
  } finally {
    if (prevRepoAccess === undefined) delete process.env.REPO_ACCESS_ENABLED;
    else process.env.REPO_ACCESS_ENABLED = prevRepoAccess;
    NativeConnection.connect = origNativeConnect;
    Connection.connect = origClientConnect;
    Worker.create = origWorkerCreate;
  }
});

test('version 1 snapshot envelopes round-trip git and scratch golden fixtures and reject invalid payloads', () => {
  const gitEnvelope = {
    version: 1,
    kind: 'git',
    repo: 'org/repo',
    baseBranch: 'main',
    baseCommit: '0123456789abcdef0123456789abcdef01234567',
    diffBase64: Buffer.from('diff --git a/a.txt b/a.txt\n').toString('base64'),
    opencodeSession: {
      sessionId: 'sess-git',
      exportJson: '{"id":"sess-git"}',
    },
    createdAt: 1700000000000,
  };
  assert.deepEqual(
    unpackWorkspaceSnapshot(gzipSync(Buffer.from(JSON.stringify(gitEnvelope), 'utf8'))),
    gitEnvelope,
  );

  const scratchEnvelope = {
    version: 1,
    kind: 'scratch',
    files: [
      {
        path: 'notes/summary.txt',
        mode: 0o644,
        contentBase64: Buffer.from('hello scratch\n').toString('base64'),
      },
    ],
    opencodeSession: {
      sessionId: 'sess-scratch',
      exportJson: '{"id":"sess-scratch"}',
    },
    createdAt: 1700000000001,
  };
  assert.deepEqual(
    unpackWorkspaceSnapshot(gzipSync(Buffer.from(JSON.stringify(scratchEnvelope), 'utf8'))),
    scratchEnvelope,
  );

  // Non-gzip input must be rejected
  assert.throws(() => unpackWorkspaceSnapshot(Buffer.from('not-gzip', 'utf8')));

  // Missing version: 1 must be rejected
  assert.throws(
    () =>
      unpackWorkspaceSnapshot(
        gzipSync(Buffer.from(JSON.stringify({ kind: 'git', createdAt: 1 }), 'utf8')),
      ),
    /invalid workspace snapshot envelope/,
  );

  // Invalid version must be rejected
  assert.throws(
    () =>
      unpackWorkspaceSnapshot(
        gzipSync(Buffer.from(JSON.stringify({ version: 2, kind: 'git', createdAt: 1 }), 'utf8')),
      ),
    /invalid workspace snapshot envelope/,
  );

  // Invalid kind must be rejected
  assert.throws(
    () =>
      unpackWorkspaceSnapshot(
        gzipSync(Buffer.from(JSON.stringify({ version: 1, kind: 'tar', createdAt: 1 }), 'utf8')),
      ),
    /invalid workspace snapshot envelope/,
  );
});

test('core and sandbox-sts referenceRepoDirName implementations match across <200, =200, and >200 char paths', () => {
  const exact200 = `${'a'.repeat(100)}/${'b'.repeat(98)}`; // 100 + '__' (2) + 98 = 200
  assert.equal(exact200.replace(/\//g, '__').length, 200);

  const exact201 = `${'a'.repeat(100)}/${'b'.repeat(99)}`; // 100 + '__' (2) + 99 = 201
  assert.equal(exact201.replace(/\//g, '__').length, 201);

  const cases = [
    'org/repo',
    'group/subgroup/nested-service',
    'corp.io/team_1/sub-2/api.v2',
    `${'x'.repeat(90)}/${'y'.repeat(107)}`, // 199 chars flat (<200)
    exact200, // =200 chars flat
    exact201, // 201 chars flat (>200)
    `${'group'.repeat(12)}/${'sub'.repeat(25)}/${'team'.repeat(20)}/${'service'.repeat(12)}`, // >200 multi-segment
    `org/${'deep-sub/'.repeat(30)}final-repo`, // >200 deep hierarchy
  ];

  for (const repo of cases) {
    const fromCore = coreReferenceRepoDirName(repo);
    const fromSandbox = sandboxReferenceRepoDirName(repo);
    assert.equal(fromCore, fromSandbox, `mismatch for repo (${repo.length} chars): ${repo}`);
    const flatLen = repo.replace(/\//g, '__').length;
    if (flatLen <= 200) {
      assert.equal(fromCore.length, flatLen);
    } else {
      assert.equal(fromCore.length, 197); // 180 + '-' + 16 hex chars
    }
  }
});
