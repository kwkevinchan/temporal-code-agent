import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { orchestratorActivities } from '@temporal-code-agent/core/activities';
import { runCodeAgentWorkflow } from '@temporal-code-agent/core/codeAgent';
import { runUserQuotaWorkflow } from '@temporal-code-agent/core/userQuota';
import { quotaSlotGranted, stopDelegation } from '@temporal-code-agent/core/workflows';
import { WorkspaceError, WorkspaceService } from '@temporal-code-agent/core/workspace';
import {
  LlmProxy,
  PatchStore,
  TokenExchangeService,
  Worker,
  createMemoryOrchestratorStores,
  createSandboxActivities,
  createSandboxActivitiesForRoot,
  emptyMcpGatewayConfig,
  encryptTicket,
} from './contractHarness.mjs';

const require = createRequire(import.meta.url);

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

const TEST_EXCHANGE_KEY = Buffer.alloc(32, 7);

function makeTicket(overrides = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  return encryptTicket(
    TEST_EXCHANGE_KEY,
    {
      alg: 'dir',
      enc: 'A256GCM',
      workflowId: overrides.workflowId ?? 'wf-1',
      requestedBy: overrides.requestedBy ?? 'user:default/alice',
      trigger: overrides.trigger ?? 'user',
      exp: overrides.exp ?? nowSec + 300,
    },
    {
      refreshToken: overrides.refreshToken ?? 'refresh-token-1',
    },
  );
}

function makeFakeExchange(runs) {
  return new TokenExchangeService({
    config: {
      key: TEST_EXCHANGE_KEY,
      refreshIntervalMs: 600_000,
      ticketLifetimeSeconds: 300,
    },
    adapter: {
      refreshToken: async () => ({ accessToken: 'access-1', refreshToken: 'refresh-2' }),
      exchangeToken: async () => ({ accessToken: 'exchanged-1' }),
      exchangeSecondaryToken: async () => {
        const b64url = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
        return {
          token: `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({ sub: 'user:default/alice', scope: 'backstage-actions:write' })}.sig`,
        };
      },
      revokeToken: async () => {},
    },
    runs,
  });
}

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
    verify: async () => ({
      verified: true,
      jti: 'jti-1',
      requestedBy: 'user:default/alice',
      approvedBy: 'user:default/alice',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  };
  const workspaces =
    overrides.workspaces ??
    new WorkspaceService({
      workspaces: stores.workspaces,
      patches: patchStore,
    });
  return {
    stores,
    proxy,
    patchStore,
    workspaces,
    acts: orchestratorActivities(
      proxy,
      'http://127.0.0.1:8080/v1',
      grantVerifier,
      patchStore,
      overrides.pushImpl,
      overrides.discoveryOptions ?? {
        describeTaskQueue: async () => ({ pollers: [] }),
        namespace: 'default',
      },
      overrides.mcp,
      stores.runs,
      overrides.exchange,
      overrides.audit ?? { grants: stores.repoGrants, downloads: stores.bundleDownloads },
      workspaces,
      overrides.delegationDeps,
    ),
  };
}

function makeLocalGitRepo(tmpRoot) {
  const bareDir = join(tmpRoot, 'repo.git');
  const workDir = join(tmpRoot, 'work');
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bareDir], { stdio: 'ignore' });
  execFileSync('git', ['clone', bareDir, workDir], { stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: workDir, stdio: 'ignore' });
  writeFileSync(join(workDir, 'README.md'), 'hello contract\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['push', 'origin', 'main'], { cwd: workDir, stdio: 'ignore' });
  const bundlePath = join(tmpRoot, 'repo.bundle');
  execFileSync('git', ['bundle', 'create', bundlePath, '--all'], { cwd: bareDir, stdio: 'ignore' });
  return { bareDir, workDir, bundlePath };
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

test('deliverDelegationResult rejects non-JWT or sub-less exchanged token with DelegationOwnerMismatch', async () => {
  const b64url = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const sublessJwt = `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({ scope: 'backstage-actions:write' })}.sig`;

  for (const token of ['opaque-non-jwt-token', sublessJwt]) {
    let fetched = false;
    const { acts } = makeOrchestratorDeps({
      exchange: {
        config: { key: Buffer.alloc(32, 7) },
        exchangeBackstageToken: async () => ({
          ok: true,
          token,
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
        fetchImpl: async () => {
          fetched = true;
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    });

    await assert.rejects(
      acts.deliverDelegationResult({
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
      }),
      err => {
        assert.equal(err?.type, 'DelegationOwnerMismatch');
        assert.equal(err?.nonRetryable, true);
        return true;
      },
    );
    assert.equal(fetched, false);
  }
});

test('callee contract: all 36 orchestrator activities match wire input and output shapes', async () => {
  const tested = new Set();
  const prevRepoAccess = process.env.REPO_ACCESS_ENABLED;
  const prevRepoAllow = process.env.GIT_READABLE_REPOS;
  const prevUpsert = process.env.UPSERT_SEARCH_ATTRIBUTES;
  const prevGitHost = process.env.GIT_HOST;
  const prevRepoMemory = process.env.REPO_MEMORY_ENABLED;

  const pushedInputs = [];
  const quotaCalls = [];
  const stores = createMemoryOrchestratorStores();
  const exchange = makeFakeExchange(stores.runs);
  const proxy = new LlmProxy({
    runKeyStore: stores.runKeys,
    upstreamBaseUrl: 'http://127.0.0.1:1/v1',
    upstreamKey: 'test-key',
    model: 'test-model',
  });
  const patchStore = new PatchStore({ store: stores.patches });
  const workspaces = new WorkspaceService({ workspaces: stores.workspaces, patches: patchStore });

  const acts = orchestratorActivities(
    proxy,
    'http://127.0.0.1:8080/v1',
    {
      verify: async () => ({
        verified: true,
        jti: 'jti-callee',
        requestedBy: 'user:default/alice',
        approvedBy: 'user:default/alice',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    },
    patchStore,
    async args => {
      pushedInputs.push(args);
      return {
        branch: args.branch,
        commitSha: 'a'.repeat(40),
        compareUrl: `https://git.example.com/${args.repo}/compare/${args.baseBranch}...${args.branch}`,
        changeUrl: `https://git.example.com/${args.repo}/pull/1`,
      };
    },
    {
      describeTaskQueue: async req => ({
        pollers: req.taskQueue?.name === 'agent-sandbox-0' ? [{ identity: 'sandbox-0' }] : [],
      }),
      namespace: 'default',
    },
    { config: emptyMcpGatewayConfig(), publicUrl: 'http://127.0.0.1:8080/mcp' },
    stores.runs,
    exchange,
    { grants: stores.repoGrants, downloads: stores.bundleDownloads },
    workspaces,
    {
      runStore: stores.runs,
      exchange,
      mcpCalls: stores.mcpCalls,
      quotaClient: {
        signalWithStartRequest: async args => {
          quotaCalls.push(['request', args]);
        },
        signalRelease: async args => {
          quotaCalls.push(['release', args]);
        },
        signalCancel: async args => {
          quotaCalls.push(['cancel', args]);
        },
        isWorkflowRunning: async workflowId => {
          quotaCalls.push(['running', workflowId]);
          return true;
        },
      },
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
  );

  try {
    delete process.env.UPSERT_SEARCH_ATTRIBUTES;
    delete process.env.REPO_MEMORY_ENABLED;
    delete process.env.GIT_HOST;
    process.env.REPO_ACCESS_ENABLED = 'true';
    process.env.GIT_READABLE_REPOS = 'org/repo';

    // 1. verifyGrant
    const vg = await acts.verifyGrant({
      grant: 'g-1',
      workflowId: 'wf-1',
      runId: 'r-1',
      requestedBy: 'user:default/alice',
      approvedBy: 'user:default/alice',
    });
    assert.deepEqual(Object.keys(vg).sort(), ['approvedBy', 'expiresAt', 'jti', 'requestedBy', 'verified']);
    assert.equal(vg.verified, true);
    tested.add('verifyGrant');

    // 2. issueRunKey
    const irk = await acts.issueRunKey({
      runId: 'wf-1/r-1',
      ttlSeconds: 60,
      maxTokens: 1000,
      mcp: { verified: true, requestedBy: 'user:default/alice' },
      repo: 'org/repo',
      branch: 'main',
    });
    assert.deepEqual(Object.keys(irk).sort(), ['baseUrl', 'key', 'mcpUrl']);
    assert.equal(irk.baseUrl, 'http://127.0.0.1:8080/v1');
    assert.equal(irk.mcpUrl, 'http://127.0.0.1:8080/mcp');
    tested.add('issueRunKey');

    // 3. discoverSandboxes
    const ds = await acts.discoverSandboxes();
    assert.equal(Array.isArray(ds), true);
    tested.add('discoverSandboxes');

    // 4. sourceFor
    const sf = await acts.sourceFor({ runId: 'wf-1/r-1', repo: 'org/repo', branch: 'main' });
    assert.deepEqual(Object.keys(sf), ['bundleUrl']);
    assert.equal(sf.bundleUrl, 'http://127.0.0.1:8080/bundle/org/repo/main');
    tested.add('sourceFor');

    // 5. pushAndOpenPR
    const patchBytes = Buffer.from('diff --git a/a.txt b/a.txt\n', 'utf8');
    const savedPatch = await patchStore.save(patchBytes);
    const pr = await acts.pushAndOpenPR({
      repo: 'org/repo',
      baseBranch: 'main',
      branch: 'code-agent/1',
      patchRef: savedPatch,
      title: 'Contract PR',
      revise: true,
    });
    assert.deepEqual(Object.keys(pushedInputs[0]).sort(), ['baseBranch', 'branch', 'patch', 'repo', 'revise', 'title']);
    assert.deepEqual(Object.keys(pr).sort(), ['branch', 'changeUrl', 'commitSha', 'compareUrl']);
    tested.add('pushAndOpenPR');

    // 6. branchLinks
    const bl = await acts.branchLinks({ repo: 'org/repo', baseBranch: 'main', branch: 'code-agent/1' });
    assert.equal(typeof bl, 'object');
    assert.notEqual(bl, null);
    tested.add('branchLinks');

    // 7. countAgentRevisions (unallowed repo fails fast offline after validating wire input)
    await assert.rejects(
      () =>
        acts.countAgentRevisions({
          repo: 'blocked/repo',
          baseBranch: 'main',
          targetBranch: 'code-agent/1',
        }),
      /repo not allowed/,
    );
    tested.add('countAgentRevisions');

    // 8. proposeRepoMemory
    const mem = await acts.proposeRepoMemory({
      repo: 'org/repo',
      branch: 'code-agent/1',
      baseBranch: 'main',
      spec: 'Add tests',
      summary: 'done',
      files: ['a.txt'],
      memoryCandidates: 'learned something',
    });
    assert.equal(typeof mem.status, 'string');
    tested.add('proposeRepoMemory');

    // 9. acceptTicket
    const at = await acts.acceptTicket({
      runId: 'wf-1/r-1',
      workflowId: 'wf-1',
      verified: true,
      requestedBy: 'user:default/alice',
      ticket: makeTicket({ workflowId: 'wf-1', requestedBy: 'user:default/alice' }),
      maxTokens: 1000,
      ttlSeconds: 300,
    });
    assert.deepEqual(Object.keys(at).sort(), ['accepted', 'refreshIntervalMs', 'trigger']);
    assert.equal(at.accepted, true);
    tested.add('acceptTicket');

    // 10. refreshUserTicket
    const rut = await acts.refreshUserTicket({ runId: 'wf-1/r-1' });
    assert.deepEqual(Object.keys(rut), ['ok']);
    assert.equal(rut.ok, true);
    tested.add('refreshUserTicket');

    // 11. reauthStatus
    const rs = await acts.reauthStatus({ runId: 'wf-1/r-1' });
    assert.deepEqual(Object.keys(rs), ['trigger']);
    assert.equal(rs.trigger, 'user');
    tested.add('reauthStatus');

    // 12. acceptReauthTicket
    const art = await acts.acceptReauthTicket({
      runId: 'wf-1/r-1',
      workflowId: 'wf-1',
      requestedBy: 'user:default/alice',
      ticket: makeTicket({ workflowId: 'wf-1', requestedBy: 'user:default/alice' }),
    });
    assert.deepEqual(Object.keys(art), ['accepted']);
    assert.equal(art.accepted, true);
    tested.add('acceptReauthTicket');

    // 13. pendingWriteApprovals
    const pwa = await acts.pendingWriteApprovals({ runId: 'wf-1/r-1', includeAddedRepos: true });
    assert.deepEqual(Object.keys(pwa), ['pending']);
    assert.deepEqual(pwa.pending, []);
    tested.add('pendingWriteApprovals');

    // 14. clearAddedRepos
    const car = await acts.clearAddedRepos({ runId: 'wf-1/r-1' });
    assert.equal(car, undefined);
    tested.add('clearAddedRepos');

    // 15. decideWriteApprovals
    const dwa = await acts.decideWriteApprovals({
      runId: 'wf-1/r-1',
      ids: ['wa-1'],
      repoAccessIds: ['ra-1'],
      decision: 'approve',
      reason: 'ok',
      answeredBy: 'user:default/alice',
    });
    assert.deepEqual(Object.keys(dwa), ['updated']);
    assert.equal(dwa.updated, 0);
    tested.add('decideWriteApprovals');

    // 16. clearReauth
    const cr = await acts.clearReauth({ runId: 'wf-1/r-1' });
    assert.equal(cr, undefined);
    tested.add('clearReauth');

    // 17. revokeRunKey
    const rrk = await acts.revokeRunKey({
      runId: 'wf-1/r-1',
      extendTtlSeconds: 60,
      waiting: { waiting: true, reason: 'ask' },
    });
    assert.deepEqual(Object.keys(rrk), ['usedTokens']);
    assert.equal(typeof rrk.usedTokens, 'number');
    tested.add('revokeRunKey');

    // 18. createWorkspace
    const cw = await acts.createWorkspace({
      owner: 'user:default/alice',
      holder: 'wf-1/r-1',
    });
    assert.deepEqual(Object.keys(cw).sort(), [
      'heartbeatUrl',
      'lease',
      'leaseHeartbeatMs',
      'leaseTtlMs',
      'maxSnapshotBytes',
      'snapshotUploadUrl',
      'workspace',
    ]);
    tested.add('createWorkspace');

    const workspaceId = cw.workspace.id;
    const leaseId = cw.lease.leaseId;

    // 19. heartbeatWorkspaceLease
    const hb = await acts.heartbeatWorkspaceLease({
      workspaceId,
      owner: 'user:default/alice',
      leaseId,
    });
    assert.equal(hb.leaseId, leaseId);
    assert.equal(typeof hb.expiresAt, 'number');
    tested.add('heartbeatWorkspaceLease');

    // 20. verifyWorkspaceLease
    const vwl = await acts.verifyWorkspaceLease({
      workspaceId,
      owner: 'user:default/alice',
      leaseId,
    });
    assert.deepEqual(Object.keys(vwl).sort(), [
      'heartbeatUrl',
      'lease',
      'leaseHeartbeatMs',
      'leaseTtlMs',
      'maxSnapshotBytes',
      'snapshotUploadUrl',
      'workspace',
    ]);
    tested.add('verifyWorkspaceLease');

    // 21. commitWorkspaceSnapshot
    const snapBlob = await workspaces.storeSnapshotBlob(Buffer.from('fake-gzip', 'utf8'), 60_000);
    const cws = await acts.commitWorkspaceSnapshot({
      workspaceId,
      owner: 'user:default/alice',
      leaseId,
      snapshot: {
        patchRef: snapBlob,
        kind: 'scratch',
        compression: 'gzip',
        createdAt: Date.now(),
      },
    });
    assert.equal(cws.id, workspaceId);
    assert.equal(cws.latestSnapshot?.kind, 'scratch');
    tested.add('commitWorkspaceSnapshot');

    // 22. releaseWorkspaceLease
    const rwl = await acts.releaseWorkspaceLease({
      workspaceId,
      owner: 'user:default/alice',
      leaseId,
    });
    assert.equal(rwl.id, workspaceId);
    assert.equal(rwl.lease, null);
    tested.add('releaseWorkspaceLease');

    // 23. claimWorkspaceLease
    const cl = await acts.claimWorkspaceLease({
      workspaceId,
      owner: 'user:default/alice',
      holder: 'wf-1/r-2',
    });
    assert.deepEqual(Object.keys(cl).sort(), [
      'heartbeatUrl',
      'lease',
      'leaseHeartbeatMs',
      'leaseTtlMs',
      'maxSnapshotBytes',
      'snapshotUploadUrl',
      'snapshotUrl',
      'workspace',
    ]);
    tested.add('claimWorkspaceLease');

    // 24. inspectWorkspace
    const iw = await acts.inspectWorkspace({
      workspaceId,
      owner: 'user:default/alice',
    });
    assert.equal(iw.id, workspaceId);
    tested.add('inspectWorkspace');

    // 25. listWorkspaces
    const lw = await acts.listWorkspaces({
      owner: 'user:default/alice',
      includeTombstones: false,
    });
    assert.equal(Array.isArray(lw), true);
    assert.equal(lw.length, 1);
    tested.add('listWorkspaces');

    // 26. destroyWorkspace
    const dw = await acts.destroyWorkspace({
      workspaceId,
      owner: 'user:default/alice',
      force: true,
    });
    assert.equal(dw.id, workspaceId);
    assert.equal(dw.status, 'destroyed');
    tested.add('destroyWorkspace');

    // 27. acceptDelegationAuth
    const ada = await acts.acceptDelegationAuth({
      runId: 'del-1/r-1',
      workflowId: 'del-1',
      verified: true,
      owner: 'user:default/alice',
      ticket: makeTicket({ workflowId: 'del-1', requestedBy: 'user:default/alice' }),
      maxTokens: 1000,
      ttlSeconds: 300,
    });
    assert.deepEqual(Object.keys(ada), ['accepted']);
    assert.equal(ada.accepted, true);
    tested.add('acceptDelegationAuth');

    // 28. extendDelegationRunExpiry
    const edre = await acts.extendDelegationRunExpiry({ runId: 'del-1/r-1', ttlSeconds: 600 });
    assert.equal(edre, undefined);
    tested.add('extendDelegationRunExpiry');

    // 29. prepareChildDelegation
    const pcd = await acts.prepareChildDelegation({
      parentRunId: 'del-1/r-1',
      childWorkflowId: 'child-1',
      owner: 'user:default/alice',
      approvedBy: 'user:default/alice',
      verified: true,
    });
    assert.deepEqual(Object.keys(pcd).sort(), ['grant', 'ticket']);
    assert.equal(typeof pcd.grant, 'string');
    assert.equal(typeof pcd.ticket, 'string');
    tested.add('prepareChildDelegation');

    // 30. runToolCallCount
    const rtcc = await acts.runToolCallCount({ runId: 'del-1/r-1' });
    assert.deepEqual(Object.keys(rtcc).sort(), ['bytes', 'calls']);
    assert.equal(rtcc.calls, 0);
    assert.equal(rtcc.bytes, 0);
    tested.add('runToolCallCount');

    // 31. deliverDelegationResult
    const ddr = await acts.deliverDelegationResult({
      runId: 'del-1/r-1',
      owner: 'user:default/alice',
      delivery: { conversationId: 'conv-1' },
      result: {
        delegationId: 'del-1',
        owner: 'user:default/alice',
        status: 'completed',
        summary: 'ok',
        steps: [],
        usedTokens: 1,
        toolCalls: 0,
        executionMs: 10,
        circuitBreakerTripped: false,
      },
    });
    assert.deepEqual(ddr, { delivered: true, statusCode: 200 });
    tested.add('deliverDelegationResult');

    // 32. revokeDelegationAuth
    const rda = await acts.revokeDelegationAuth({ runId: 'del-1/r-1' });
    assert.deepEqual(Object.keys(rda), ['revoked']);
    assert.equal(rda.revoked, true);
    tested.add('revokeDelegationAuth');

    // 33. requestQuotaSlot
    const rqs = await acts.requestQuotaSlot({
      quotaWorkflowId: 'delegation-quota:user:default/alice',
      owner: 'user:default/alice',
      maxConcurrent: 2,
      delegationWorkflowId: 'del-1',
      taskQueue: 'code-agent',
    });
    assert.equal(rqs, undefined);
    tested.add('requestQuotaSlot');

    // 34. releaseQuotaSlot
    const relq = await acts.releaseQuotaSlot({
      quotaWorkflowId: 'delegation-quota:user:default/alice',
      delegationWorkflowId: 'del-1',
    });
    assert.equal(relq, undefined);
    tested.add('releaseQuotaSlot');

    // 35. cancelQuotaRequest
    const canq = await acts.cancelQuotaRequest({
      quotaWorkflowId: 'delegation-quota:user:default/alice',
      delegationWorkflowId: 'del-1',
    });
    assert.equal(canq, undefined);
    tested.add('cancelQuotaRequest');

    // 36. isWorkflowRunning
    const iwr = await acts.isWorkflowRunning({ workflowId: 'del-1' });
    assert.deepEqual(Object.keys(iwr), ['running']);
    assert.equal(iwr.running, true);
    tested.add('isWorkflowRunning');

    assert.equal(quotaCalls.length, 4);
    assert.deepEqual([...tested].sort(), EXPECTED_ORCHESTRATOR_ACTIVITIES);
  } finally {
    if (prevRepoAccess === undefined) delete process.env.REPO_ACCESS_ENABLED;
    else process.env.REPO_ACCESS_ENABLED = prevRepoAccess;
    if (prevRepoAllow === undefined) delete process.env.GIT_READABLE_REPOS;
    else process.env.GIT_READABLE_REPOS = prevRepoAllow;
    if (prevUpsert === undefined) delete process.env.UPSERT_SEARCH_ATTRIBUTES;
    else process.env.UPSERT_SEARCH_ATTRIBUTES = prevUpsert;
    if (prevGitHost === undefined) delete process.env.GIT_HOST;
    else process.env.GIT_HOST = prevGitHost;
    if (prevRepoMemory === undefined) delete process.env.REPO_MEMORY_ENABLED;
    else process.env.REPO_MEMORY_ENABLED = prevRepoMemory;
  }
});

test('callee contract: all 5 sandbox activities match wire input and output shapes', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'contract-sandbox-'));
  const tested = new Set();
  const uploadedPatches = [];
  const uploadedSnapshots = [];

  const { bundlePath } = makeLocalGitRepo(tmpRoot);
  const bundleBuf = readFileSync(bundlePath);

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.method === 'GET' && req.url === '/bundle') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(bundleBuf);
        return;
      }
      if (req.method === 'GET' && req.url === '/repos') {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      if (req.method === 'POST' && req.url === '/patches') {
        uploadedPatches.push(body);
        const ref = {
          id: 'patch-0123456789abcdef0123456789abcdef',
          sha256: createHash('sha256').update(body).digest('hex'),
          bytes: body.length,
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(ref));
        return;
      }
      if (req.method === 'POST' && req.url === '/snapshots') {
        uploadedSnapshots.push(body);
        const ref = {
          id: 'snap-0123456789abcdef0123456789abcdef',
          sha256: createHash('sha256').update(body).digest('hex'),
          bytes: body.length,
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(ref));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const controller = new AbortController();

  try {
    const sandboxActs = createSandboxActivitiesForRoot(join(tmpRoot, 'ws-root'), {
      heartbeatMs: 60_000,
      getContext: () => ({
        heartbeat: () => {},
        cancellationSignal: controller.signal,
      }),
      runner: {
        run: async opts => {
          writeFileSync(join(opts.workdir, 'README.md'), 'hello contract updated\n', 'utf8');
          return {
            summary: 'updated README',
            bashLog: ['echo ok'],
            sessionId: 'sess-contract-1',
          };
        },
      },
      exportSession: async sessionId => JSON.stringify({ id: sessionId }),
    });

    // 1. prepareWorkspace
    const prepared = await sandboxActs.prepareWorkspace({
      workspaceKey: 'ws-contract',
      taskId: 'task-1',
      repo: 'org/repo',
      baseBranch: 'main',
      bundleUrl: `${baseUrl}/bundle`,
      runKey: 'rk-1',
    });
    assert.deepEqual(Object.keys(prepared).sort(), ['path', 'sha']);
    assert.match(prepared.sha, /^[0-9a-f]{40}$/);
    tested.add('prepareWorkspace');

    // 2. runAgent
    const agentRes = await sandboxActs.runAgent({
      path: prepared.path,
      workspaceKey: 'ws-contract',
      spec: 'Update README',
      role: 'coder',
      llmBaseUrl: `${baseUrl}/v1`,
      runKey: 'rk-1',
      maxSeconds: 60,
    });
    assert.deepEqual(Object.keys(agentRes).sort(), ['artifacts', 'patchRef', 'sessionId', 'summary']);
    assert.equal(agentRes.summary, 'updated README');
    assert.equal(uploadedPatches.length, 1);
    tested.add('runAgent');

    // 3. verifyWorkspace
    const verifyRes = await sandboxActs.verifyWorkspace({
      path: prepared.path,
      workspaceKey: 'ws-contract',
      commands: ['node -e "process.exit(0)"'],
    });
    assert.deepEqual(Object.keys(verifyRes).sort(), ['passed', 'steps']);
    assert.equal(verifyRes.passed, true);
    assert.equal(verifyRes.steps.length, 1);
    tested.add('verifyWorkspace');

    // 4. snapshotWorkspace
    const snapRes = await sandboxActs.snapshotWorkspace({
      path: prepared.path,
      workspaceKey: 'ws-contract',
      repo: 'org/repo',
      baseBranch: 'main',
      sessionId: 'sess-contract-1',
      snapshotUploadUrl: `${baseUrl}/snapshots`,
      runKey: 'rk-1',
      leaseId: 'lease-1',
    });
    assert.deepEqual(Object.keys(snapRes).sort(), [
      'baseBranch',
      'baseCommit',
      'compression',
      'createdAt',
      'kind',
      'opencodeSessionId',
      'patchRef',
      'repo',
    ]);
    assert.equal(snapRes.kind, 'git');
    assert.equal(snapRes.compression, 'gzip');
    assert.equal(uploadedSnapshots.length, 1);
    tested.add('snapshotWorkspace');

    // 5. cleanupWorkspace
    const cleaned = await sandboxActs.cleanupWorkspace({ path: prepared.path });
    assert.equal(cleaned, undefined);
    tested.add('cleanupWorkspace');

    assert.deepEqual([...tested].sort(), EXPECTED_SANDBOX_ACTIVITIES);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('caller contract: runCodeAgentWorkflow emits expected wire argument keys to activities', async () => {
  const calls = [];
  const record = (name, arg) => calls.push({ name, keys: arg && typeof arg === 'object' ? Object.keys(arg).sort() : [] });

  const sandboxProvider = {
    create: async input => {
      record('sandbox.create', input);
      return { id: 'sb-1', sandboxQueue: 'agent-sandbox-0', path: '/workspace/sessions/ws/task', sha: '0'.repeat(40) };
    },
    exec: async (handle, input) => {
      record('sandbox.exec', input);
      return {
        summary: 'done',
        artifacts: [],
        memoryCandidates: 'learned rule',
        patchRef: { id: 'patch-0123456789abcdef0123456789abcdef', sha256: 'a'.repeat(64), bytes: 12 },
      };
    },
    verify: async (handle, input) => {
      record('sandbox.verify', input);
      return { passed: true, steps: [] };
    },
    snapshot: async (handle, input) => {
      record('sandbox.snapshot', input);
      return {
        patchRef: { id: 'patch-1123456789abcdef0123456789abcdef', sha256: 'b'.repeat(64), bytes: 20 },
        kind: 'git',
        compression: 'gzip',
        createdAt: 1,
      };
    },
    kill: async handle => {
      record('sandbox.kill', handle);
    },
  };

  const orchestrator = {
    verifyGrant: async arg => {
      record('verifyGrant', arg);
      return {
        verified: true,
        jti: 'j-1',
        requestedBy: 'user:default/alice',
        approvedBy: 'user:default/alice',
        expiresAt: '2099-01-01T00:00:00.000Z',
      };
    },
    acceptTicket: async arg => {
      record('acceptTicket', arg);
      return { accepted: true, trigger: 'user', refreshIntervalMs: 600_000 };
    },
    issueRunKey: async arg => {
      record('issueRunKey', arg);
      return { key: 'rk-1', baseUrl: 'http://orchestrator:8080/v1' };
    },
    sourceFor: async arg => {
      record('sourceFor', arg);
      return { bundleUrl: 'http://orchestrator:8080/bundle/org/repo/main' };
    },
    createWorkspace: async arg => {
      record('createWorkspace', arg);
      return {
        workspace: {
          id: 'ws-0123456789abcdef0123456789abcdef',
          owner: 'user:default/alice',
          status: 'active',
          repo: 'org/repo',
          baseBranch: 'main',
          createdAt: 1,
          updatedAt: 1,
          lastActivityAt: 1,
          idleExpiresAt: 100,
          hardExpiresAt: 200,
        },
        lease: {
          leaseId: 'lease-0123456789abcdef0123456789abcdef',
          holder: 'wf-caller-1/run-1',
          acquiredAt: 1,
          heartbeatAt: 1,
          expiresAt: 120_001,
        },
        snapshotUploadUrl: 'http://orchestrator:8080/workspaces/ws-0123456789abcdef0123456789abcdef/snapshots',
        heartbeatUrl: 'http://orchestrator:8080/workspaces/ws-0123456789abcdef0123456789abcdef/heartbeat',
        leaseHeartbeatMs: 30_000,
        leaseTtlMs: 120_000,
        maxSnapshotBytes: 20_971_520,
      };
    },
    heartbeatWorkspaceLease: async arg => {
      record('heartbeatWorkspaceLease', arg);
      return {
        leaseId: arg.leaseId,
        holder: 'wf-caller-1/run-1',
        acquiredAt: 1,
        heartbeatAt: 2,
        expiresAt: 120_002,
      };
    },
    commitWorkspaceSnapshot: async arg => {
      record('commitWorkspaceSnapshot', arg);
      return { id: arg.workspaceId };
    },
    releaseWorkspaceLease: async arg => {
      record('releaseWorkspaceLease', arg);
      return { id: arg.workspaceId };
    },
    revokeRunKey: async arg => {
      record('revokeRunKey', arg);
      return { usedTokens: 10 };
    },
    refreshUserTicket: async arg => {
      record('refreshUserTicket', arg);
      return { ok: true };
    },
    clearReauth: async arg => {
      record('clearReauth', arg);
    },
    decideWriteApprovals: async arg => {
      record('decideWriteApprovals', arg);
      return { updated: 2 };
    },
    clearAddedRepos: async arg => {
      record('clearAddedRepos', arg);
    },
    pendingWriteApprovals: async arg => {
      record('pendingWriteApprovals', arg);
      if (calls.filter(c => c.name === 'pendingWriteApprovals').length === 1) {
        return {
          pending: [
            {
              id: 'wa-1',
              upstream: 'docs',
              tool: 'publish',
              arguments: { title: 'doc' },
              requestedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          repoAccess: [
            {
              id: 'ra-1',
              repo: 'org/ref',
              branch: 'main',
              requestedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          reposAdded: [{ repo: 'org/auto', branch: 'main' }],
        };
      }
      return { pending: [] };
    },
    reauthStatus: async arg => {
      record('reauthStatus', arg);
      if (calls.filter(c => c.name === 'reauthStatus').length === 1) {
        return { trigger: 'user', pending: { upstream: 'docs', at: '2026-01-01T00:00:00.000Z' } };
      }
      return { trigger: 'user' };
    },
    countAgentRevisions: async arg => {
      record('countAgentRevisions', arg);
      return 0;
    },
    pushAndOpenPR: async arg => {
      record('pushAndOpenPR', arg);
      return {
        branch: arg.branch,
        commitSha: 'c'.repeat(40),
        files: ['a.txt'],
        compareUrl: 'https://git.example.com/compare',
      };
    },
    branchLinks: async arg => {
      record('branchLinks', arg);
      return {};
    },
    proposeRepoMemory: async arg => {
      record('proposeRepoMemory', arg);
      return { status: 'skipped' };
    },
  };

  let fakeNow = 1_700_000_000_000;
  const registeredHandlers = new Map();
  let reauthTimedOut = false;
  let waitCondCalls = 0;

  const result = await runCodeAgentWorkflow(
    [
      {
        workspaceKey: 'ws-caller-1',
        repo: 'org/repo',
        baseBranch: 'main',
        targetBranch: 'code-agent/caller-1',
        spec: 'Add tests',
        role: 'coder',
        humanAnswerTimeoutHours: 1,
        workspace: { scratch: false },
        delegation: {
          grant: 'g-1',
          ticket: 'jwe-1',
          requestedBy: 'user:default/alice',
          approvedBy: 'user:default/alice',
        },
      },
    ],
    {
      orchestrator,
      git: orchestrator,
      sandboxProvider,
      workflowInfo: () => ({ workflowId: 'wf-caller-1', runId: 'run-1', taskQueue: 'code-agent' }),
      nonCancellable: fn => fn(),
      runtime: {
        setHandler: (def, fn) => {
          registeredHandlers.set(def.name, fn);
        },
        condition: async fn => {
          waitCondCalls += 1;
          if (waitCondCalls > 10) throw new Error('codeAgent condition loop guard tripped');
          if (!reauthTimedOut) {
            // First wait is ReauthPending (sliced by 10m waitTick): jump past the full 1h humanAnswerTimeoutHours deadline -> triggers clearReauth({ runId }).
            reauthTimedOut = true;
            fakeNow += 2 * 3_600_000;
            return false;
          }
          // Second wait is write_approval + repo_access: deliver humanAnswer approval -> triggers decideWriteApprovals + clearAddedRepos.
          const answerFn = registeredHandlers.get('humanAnswer');
          if (answerFn) await answerFn({ answer: 'approve', answeredBy: 'user:default/bob' });
          return fn();
        },
        sleep: async () => {},
        now: () => fakeNow,
        patched: () => true,
        upsertSearchAttributes: () => {},
        log: { info: () => {}, warn: () => {} },
      },
    },
  );

  assert.equal(typeof result.summary, 'string');
  assert.equal(result.usedTokens, 10);
  const firstOf = name => calls.find(c => c.name === name)?.keys;
  assert.deepEqual(firstOf('verifyGrant'), ['approvedBy', 'grant', 'requestedBy', 'runId', 'workflowId']);
  assert.deepEqual(firstOf('acceptTicket'), ['maxTokens', 'requestedBy', 'runId', 'ticket', 'ttlSeconds', 'verified', 'workflowId']);
  assert.deepEqual(firstOf('issueRunKey'), ['branch', 'maxTokens', 'mcp', 'repo', 'runId', 'ttlSeconds']);
  assert.deepEqual(firstOf('createWorkspace'), ['baseBranch', 'holder', 'owner', 'repo']);
  assert.deepEqual(firstOf('sourceFor'), ['branch', 'repo']);
  assert.deepEqual(firstOf('heartbeatWorkspaceLease'), ['leaseId', 'owner', 'sandboxQueue', 'workspaceId', 'worktreePath']);
  assert.deepEqual(firstOf('reauthStatus'), ['runId']);
  assert.deepEqual(firstOf('clearReauth'), ['runId']);
  assert.deepEqual(firstOf('pendingWriteApprovals'), ['includeAddedRepos', 'runId']);
  assert.deepEqual(firstOf('decideWriteApprovals'), ['answeredBy', 'decision', 'ids', 'repoAccessIds', 'runId']);
  assert.deepEqual(firstOf('clearAddedRepos'), ['runId']);
  assert.deepEqual(firstOf('countAgentRevisions'), ['baseBranch', 'repo', 'targetBranch']);
  assert.deepEqual(firstOf('commitWorkspaceSnapshot'), ['baseBranch', 'leaseId', 'owner', 'repo', 'snapshot', 'workspaceId']);
  assert.deepEqual(firstOf('releaseWorkspaceLease'), ['leaseId', 'owner', 'workspaceId']);
  assert.deepEqual(firstOf('pushAndOpenPR'), ['baseBranch', 'branch', 'patchRef', 'repo', 'revise', 'title']);
  assert.deepEqual(firstOf('proposeRepoMemory'), ['baseBranch', 'branch', 'files', 'memoryCandidates', 'repo', 'spec', 'summary']);
  const lastRevoke = [...calls].reverse().find(c => c.name === 'revokeRunKey')?.keys;
  assert.deepEqual(lastRevoke, ['runId', 'waiting']);
});

test('caller contract: delegationWorkflow and runUserQuotaWorkflow emit expected wire argument keys', async () => {
  const calls = [];
  const record = (name, arg) => calls.push({ name, keys: arg && typeof arg === 'object' ? Object.keys(arg).sort() : [] });

  const testEnv = await TestWorkflowEnvironment.createTimeSkipping();
  try {
    const workflowsPath = require.resolve('@temporal-code-agent/sandbox-sts/workflows');
    const orchestratorActs = {
      verifyGrant: async arg => {
        record('verifyGrant', arg);
        return {
          verified: true,
          jti: 'j-del',
          requestedBy: 'user:default/alice',
          approvedBy: 'user:default/alice',
          expiresAt: '2099-01-01T00:00:00.000Z',
          upsertSearchAttributes: false,
        };
      },
      acceptDelegationAuth: async arg => {
        record('acceptDelegationAuth', arg);
        return { accepted: true };
      },
      requestQuotaSlot: async arg => {
        record('requestQuotaSlot', arg);
        if (arg.delegationWorkflowId === 'del-caller-1') {
          const h = testEnv.client.workflow.getHandle(arg.delegationWorkflowId);
          await h.signal(quotaSlotGranted, { grantedAt: 1_700_000_000_000 });
        }
      },
      releaseQuotaSlot: async arg => {
        record('releaseQuotaSlot', arg);
      },
      cancelQuotaRequest: async arg => {
        record('cancelQuotaRequest', arg);
      },
      extendDelegationRunExpiry: async arg => {
        record('extendDelegationRunExpiry', arg);
      },
      createWorkspace: async arg => {
        record('createWorkspace', arg);
        return {
          workspace: {
            id: 'ws-0123456789abcdef0123456789abcdef',
            owner: 'user:default/alice',
            status: 'active',
            createdAt: 1,
            updatedAt: 1,
            lastActivityAt: 1,
            idleExpiresAt: 100,
            hardExpiresAt: 200,
          },
          lease: {
            leaseId: 'lease-0123456789abcdef0123456789abcdef',
            holder: arg.holder,
            acquiredAt: 1,
            heartbeatAt: 1,
            expiresAt: 120_001,
          },
          snapshotUploadUrl: 'http://orchestrator:8080/workspaces/ws-0123456789abcdef0123456789abcdef/snapshots',
          heartbeatUrl: 'http://orchestrator:8080/workspaces/ws-0123456789abcdef0123456789abcdef/heartbeat',
          leaseHeartbeatMs: 30_000,
          leaseTtlMs: 120_000,
          maxSnapshotBytes: 20_971_520,
        };
      },
      heartbeatWorkspaceLease: async arg => {
        record('heartbeatWorkspaceLease', arg);
        return {
          leaseId: arg.leaseId,
          holder: 'del-caller-1/r-1',
          acquiredAt: 1,
          heartbeatAt: 2,
          expiresAt: 120_002,
        };
      },
      discoverSandboxes: async () => {
        calls.push({ name: 'discoverSandboxes', keys: [] });
        return ['agent-sandbox-0'];
      },
      issueRunKey: async arg => {
        record('issueRunKey', arg);
        return { key: 'rk-del', baseUrl: 'http://orchestrator:8080/v1' };
      },
      revokeRunKey: async arg => {
        record('revokeRunKey', arg);
        return { usedTokens: 5, toolCalls: 1 };
      },
      runToolCallCount: async arg => {
        record('runToolCallCount', arg);
        return { calls: 1, bytes: 10 };
      },
      commitWorkspaceSnapshot: async arg => {
        record('commitWorkspaceSnapshot', arg);
        return { id: arg.workspaceId };
      },
      releaseWorkspaceLease: async arg => {
        record('releaseWorkspaceLease', arg);
        return { id: arg.workspaceId };
      },
      deliverDelegationResult: async arg => {
        record('deliverDelegationResult', arg);
        return { delivered: true, statusCode: 200 };
      },
      revokeDelegationAuth: async arg => {
        record('revokeDelegationAuth', arg);
        return { revoked: true };
      },
    };

    const sandboxActs = {
      prepareWorkspace: async arg => {
        record('sandbox.prepareWorkspace', arg);
        return { path: '/workspace/sessions/ws-del/chain', sha: '0'.repeat(40) };
      },
      runAgent: async arg => {
        record('sandbox.runAgent', arg);
        return { summary: 'step done', artifacts: [] };
      },
      verifyWorkspace: async arg => {
        record('sandbox.verifyWorkspace', arg);
        return { passed: true, steps: [] };
      },
      snapshotWorkspace: async arg => {
        record('sandbox.snapshotWorkspace', arg);
        return {
          patchRef: { id: 'patch-0123456789abcdef0123456789abcdef', sha256: 'd'.repeat(64), bytes: 10 },
          kind: 'scratch',
          compression: 'gzip',
          createdAt: 1_700_000_000_000,
        };
      },
      cleanupWorkspace: async arg => {
        record('sandbox.cleanupWorkspace', arg);
      },
    };

    const orchWorker = await Worker.create({
      connection: testEnv.nativeConnection,
      taskQueue: 'code-agent',
      workflowsPath,
      activities: orchestratorActs,
      identity: 'contract-test-orch',
    });
    const sbWorker = await Worker.create({
      connection: testEnv.nativeConnection,
      taskQueue: 'agent-sandbox-0',
      activities: sandboxActs,
      identity: 'contract-test-sb',
    });

    const delegationResult = await orchWorker.runUntil(() =>
      sbWorker.runUntil(async () => {
        const completed = await testEnv.client.workflow.execute('delegationWorkflow', {
          taskQueue: 'code-agent',
          workflowId: 'del-caller-1',
          args: [
            {
              owner: 'user:default/alice',
              workspaceKey: 'ws-del',
              brief: { instructions: 'Run one agent step' },
              delegation: {
                grant: 'g-del',
                requestedBy: 'user:default/alice',
                approvedBy: 'user:default/alice',
                ticket: 'jwe-placeholder',
              },
              quota: { exempt: false },
              resultDelivery: { pluginId: 'ai-chat', actionId: 'deliver-delegation-result' },
              steps: [
                {
                  id: 'step-1',
                  kind: 'agent',
                  title: 'Step 1',
                  instructions: 'Do work',
                  dod: 'Done',
                },
              ],
            },
          ],
        });

        // Second run stays queued for quota and receives stopDelegation -> triggers cancelQuotaRequest.
        const queuedHandle = await testEnv.client.workflow.start('delegationWorkflow', {
          taskQueue: 'code-agent',
          workflowId: 'del-caller-queued-stop',
          args: [
            {
              owner: 'user:default/alice',
              workspaceKey: 'ws-del-queued',
              brief: { instructions: 'Queued then stopped' },
              quota: { exempt: false },
              steps: [
                {
                  id: 'step-q1',
                  kind: 'agent',
                  title: 'Step Q1',
                  instructions: 'Wait in queue',
                  dod: 'Done',
                },
              ],
            },
          ],
        });
        await queuedHandle.executeUpdate(stopDelegation, { args: [{ reason: 'stop while queued' }] });
        const stoppedQueued = await queuedHandle.result();
        assert.equal(stoppedQueued.status, 'stopped');

        return completed;
      }),
    );

    assert.equal(delegationResult.status, 'completed');
    assert.equal(delegationResult.workspaceId, 'ws-0123456789abcdef0123456789abcdef');
    assert.equal(delegationResult.resultDelivered, true);
  } finally {
    await testEnv.teardown();
  }

  const firstOf = name => calls.find(c => c.name === name)?.keys;
  assert.deepEqual(firstOf('verifyGrant'), ['approvedBy', 'grant', 'requestedBy', 'runId', 'workflowId']);
  assert.deepEqual(firstOf('acceptDelegationAuth'), ['maxTokens', 'owner', 'runId', 'ticket', 'ttlSeconds', 'verified', 'workflowId']);
  assert.deepEqual(firstOf('requestQuotaSlot'), ['delegationWorkflowId', 'owner', 'quotaWorkflowId', 'taskQueue']);
  assert.deepEqual(firstOf('extendDelegationRunExpiry'), ['runId', 'ttlSeconds']);
  assert.deepEqual(firstOf('createWorkspace'), ['holder', 'owner']);
  assert.deepEqual(firstOf('sandbox.prepareWorkspace'), ['runKey', 'scratch', 'taskId', 'workspaceId', 'workspaceKey', 'workspaceLease']);
  assert.deepEqual(firstOf('sandbox.runAgent'), ['expectExistingWorktree', 'llmBaseUrl', 'maxSeconds', 'noPullRequest', 'path', 'role', 'runKey', 'spec', 'workspaceKey', 'workspaceLease']);
  assert.deepEqual(firstOf('runToolCallCount'), ['runId']);
  assert.deepEqual(firstOf('sandbox.snapshotWorkspace'), ['leaseId', 'maxBytes', 'path', 'runKey', 'snapshotUploadUrl', 'workspaceId', 'workspaceKey', 'workspaceLease']);
  assert.deepEqual(firstOf('sandbox.cleanupWorkspace'), ['path']);
  assert.deepEqual(firstOf('deliverDelegationResult'), ['delivery', 'owner', 'result', 'runId']);
  assert.deepEqual(firstOf('revokeDelegationAuth'), ['runId']);
  assert.deepEqual(firstOf('releaseQuotaSlot'), ['delegationWorkflowId', 'quotaWorkflowId']);
  assert.deepEqual(firstOf('cancelQuotaRequest'), ['delegationWorkflowId', 'quotaWorkflowId']);

  // Also check runUserQuotaWorkflow caller shape for checkWorkflowRunning without spinning.
  const quotaChecked = [];
  const quotaHandlers = new Map();
  let condCalls = 0;
  const quotaState = await runUserQuotaWorkflow(
    { owner: 'user:default/alice', maxConcurrent: 1, active: ['del-stale'], queue: ['del-next'] },
    {
      setHandler: (def, fn) => {
        quotaHandlers.set(def.name, fn);
      },
      condition: async (fn, timeoutMs) => {
        condCalls += 1;
        if (condCalls > 10) throw new Error('quota condition loop guard tripped');
        if (timeoutMs !== undefined) return false;
        const releaseFn = quotaHandlers.get('releaseQuotaSlot');
        if (releaseFn) releaseFn({ delegationWorkflowId: 'del-next' });
        return fn();
      },
      signalGranted: async () => {},
      checkWorkflowRunning: async workflowId => {
        quotaChecked.push(workflowId);
        return false;
      },
      allHandlersFinished: () => true,
      continueAsNew: async () => {
        throw new Error('unexpected continueAsNew');
      },
      now: () => 1_700_000_000_000,
      log: { info: () => {}, warn: () => {} },
      idleExitMs: 100,
      livenessCheckIntervalMs: 50,
    },
  );
  assert.deepEqual(quotaChecked, ['del-stale']);
  assert.deepEqual(quotaState.active, []);
  assert.deepEqual(quotaState.queue, []);
});
