import assert from 'node:assert/strict';
import { test } from 'node:test';
import { orchestratorActivities } from '@temporal-code-agent/core/activities';
import { WorkspaceError, WorkspaceService } from '@temporal-code-agent/core/workspace';
import {
  LlmProxy,
  PatchStore,
  createMemoryOrchestratorStores,
  createSandboxActivities,
} from './contractHarness.mjs';

const EXPECTED_ORCHESTRATOR_ACTIVITIES = [
  'acceptDelegationAuth',
  'acceptReauthTicket',
  'acceptTicket',
  'branchLinks',
  'cancelQuotaRequest',
  'claimWorkspaceLease',
  'clearAddedRepos',
  'clearReauth',
  'commitWorkspaceSnapshot',
  'countAgentRevisions',
  'createWorkspace',
  'decideWriteApprovals',
  'deliverDelegationResult',
  'destroyWorkspace',
  'discoverSandboxes',
  'extendDelegationRunExpiry',
  'heartbeatWorkspaceLease',
  'inspectWorkspace',
  'isWorkflowRunning',
  'issueRunKey',
  'listWorkspaces',
  'pendingWriteApprovals',
  'prepareChildDelegation',
  'proposeRepoMemory',
  'pushAndOpenPR',
  'reauthStatus',
  'refreshUserTicket',
  'releaseQuotaSlot',
  'releaseWorkspaceLease',
  'requestQuotaSlot',
  'revokeDelegationAuth',
  'revokeRunKey',
  'runToolCallCount',
  'sourceFor',
  'verifyGrant',
  'verifyWorkspaceLease',
];

const EXPECTED_SANDBOX_ACTIVITIES = [
  'cleanupWorkspace',
  'prepareWorkspace',
  'runAgent',
  'snapshotWorkspace',
  'verifyWorkspace',
];

function makeOrchestratorDeps(overrides = {}) {
  const stores = createMemoryOrchestratorStores();
  const proxy = new LlmProxy({
    runKeyStore: stores.runKeys,
    upstreamBaseUrl: 'http://127.0.0.1:1/v1',
    upstreamKey: 'test-key',
    model: 'test-model',
  });
  const patchStore = new PatchStore({ store: stores.patches });
  const grantVerifier = overrides.grantVerifier ?? {
    verify: async () => ({ verified: true, requestedBy: 'user:default/alice' }),
  };
  return {
    stores,
    proxy,
    patchStore,
    acts: orchestratorActivities(
      proxy,
      'http://127.0.0.1:8080/v1',
      grantVerifier,
      patchStore,
      undefined,
      {},
      undefined,
      stores.runs,
      overrides.exchange,
      undefined,
      overrides.workspaces,
      overrides.delegationDeps,
    ),
  };
}

test('orchestratorActivities exposes exactly 36 public activities without _verifyInternalChildGrant', () => {
  const { acts } = makeOrchestratorDeps();
  const keys = Object.keys(acts).sort();
  assert.equal(keys.length, 36);
  assert.deepEqual(keys, EXPECTED_ORCHESTRATOR_ACTIVITIES);
  assert.equal('_verifyInternalChildGrant' in acts, false);
});

test('createSandboxActivities exposes exactly 5 public sandbox activities', () => {
  const sandboxActs = createSandboxActivities({
    workdirRoot: '/tmp/contract-test-workspaces',
    provider: {},
  });
  const keys = Object.keys(sandboxActs).sort();
  assert.equal(keys.length, 5);
  assert.deepEqual(keys, EXPECTED_SANDBOX_ACTIVITIES);
});

test('verifyGrant attaches upsertSearchAttributes: false when UPSERT_SEARCH_ATTRIBUTES=false', async () => {
  const prev = process.env.UPSERT_SEARCH_ATTRIBUTES;
  try {
    process.env.UPSERT_SEARCH_ATTRIBUTES = 'false';
    const { acts } = makeOrchestratorDeps();
    const res = await acts.verifyGrant({
      workflowId: 'wf-1',
      runId: 'run-1',
      grant: 'external-grant',
    });
    assert.equal(res.verified, true);
    assert.equal(res.upsertSearchAttributes, false);

    delete process.env.UPSERT_SEARCH_ATTRIBUTES;
    const defaultRes = await acts.verifyGrant({
      workflowId: 'wf-1',
      runId: 'run-1',
      grant: 'external-grant',
    });
    assert.equal(defaultRes.verified, true);
    assert.equal('upsertSearchAttributes' in defaultRes, false);
  } finally {
    if (prev === undefined) delete process.env.UPSERT_SEARCH_ATTRIBUTES;
    else process.env.UPSERT_SEARCH_ATTRIBUTES = prev;
  }
});

test('pushAndOpenPR throws non-retryable PatchNotFound when patch is missing', async () => {
  const { acts } = makeOrchestratorDeps();
  await assert.rejects(
    () =>
      acts.pushAndOpenPR({
        repo: 'org/repo',
        baseBranch: 'main',
        branch: 'code-agent/test-1',
        patchRef: { id: 'patch-0123456789abcdef0123456789abcdef', sha256: '0'.repeat(64), bytes: 10 },
        title: 'Test PR',
      }),
    error => {
      assert.equal(error?.nonRetryable, true);
      assert.equal(error?.type, 'PatchNotFound');
      return true;
    },
  );
});

test('workspace errors map to non-retryable ApplicationFailure with WorkspaceErrorCode', async () => {
  const stores = createMemoryOrchestratorStores();
  const workspaces = new WorkspaceService({
    workspaces: stores.workspaces,
    patches: new PatchStore({ store: stores.patches }),
  });
  // Override lookup to deterministically throw a typed WorkspaceError.
  workspaces.inspect = async () => {
    throw new WorkspaceError('workspace_expired', 'workspace has expired');
  };
  const { acts } = makeOrchestratorDeps({ workspaces });

  await assert.rejects(
    () =>
      acts.inspectWorkspace({
        workspaceId: 'ws-0123456789abcdef0123456789abcdef',
        owner: 'user:default/alice',
      }),
    error => {
      assert.equal(error?.nonRetryable, true);
      assert.equal(error?.type, 'workspace_expired');
      return true;
    },
  );
});

test('deliverDelegationResult baseline allows non-JWT exchanged token without sub', async () => {
  const { acts } = makeOrchestratorDeps({
    exchange: {
      config: { key: Buffer.alloc(32, 7) },
      exchangeBackstageToken: async () => ({
        ok: true,
        token: 'opaque-non-jwt-token',
      }),
    },
    delegationDeps: {
      config: {
        backstageBaseUrl: 'https://backstage.example.com',
        backstageAuthUrl: 'https://backstage.example.com/api/auth/keycloak-bearer/refresh',
        resultPluginId: 'ai-chat',
        resultActionId: 'deliver-delegation-result',
        maxConcurrentPerUser: 2,
      },
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    },
  });

  const result = await acts.deliverDelegationResult({
    runId: 'del-run-1',
    owner: 'user:default/alice',
    delivery: { conversationId: 'conv-1' },
    result: {
      delegationId: 'del-1',
      owner: 'user:default/alice',
      status: 'completed',
      summary: 'Done',
      steps: [],
      usedTokens: 10,
      toolCalls: 1,
      executionMs: 100,
      circuitBreakerTripped: false,
    },
  });
  assert.deepEqual(result, { delivered: true, statusCode: 200 });
});
