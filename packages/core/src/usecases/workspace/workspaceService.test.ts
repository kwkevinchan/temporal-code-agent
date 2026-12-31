import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { ApplicationFailure, CancelledFailure } from '@temporalio/workflow';
import { runCodeAgentWorkflow, type CodeAgentWorkflowDeps } from '../../adapters/temporal-workflow/codeAgentEntry';
import { readInput as readWorkflowInput } from '../../domain/contracts/input';
import { FakeSandboxProvider } from '../../adapters/sandbox-fake/fakeProvider';
import type { WaitRuntime } from '../ports/workflowRuntime';
import { isWorkspaceError, isWorkspaceLostError } from '../../domain/workspace/types';
import { orchestratorActivities } from '../../adapters/temporal-activities';
import { pushPatch } from '../../adapters/git-cli/gitCli';
import type { GitHost } from '../ports/gitHost';
import { LlmProxy } from '../../adapters/http/orchestratorHttpServer';
import { authorizeBundleBaseCommit } from '../../adapters/repo-access/repoAccess';
import { createMemoryOrchestratorStores } from '../../adapters/store-memory/memoryStores';
import { parseWorkspaceConfig, WorkspaceError, WorkspaceService } from '../../adapters/env-config/workspaceEntry';

const readInput = (args: unknown[]) => readWorkflowInput(args, 'wf-test');

const run = promisify(execFile);

const DAY_MS = 24 * 3600_000;

test('parseWorkspaceConfig applies documented defaults and validates bounds', () => {
  const defaults = parseWorkspaceConfig({});
  assert.equal(defaults.idleTtlMs, 7 * DAY_MS);
  assert.equal(defaults.maxLifetimeMs, 30 * DAY_MS);
  assert.equal(defaults.tombstoneTtlMs, 30 * DAY_MS);
  assert.equal(defaults.leaseHeartbeatMs, 30_000);
  assert.equal(defaults.leaseTtlMs, 120_000);

  const custom = parseWorkspaceConfig({
    WORKSPACE_IDLE_TTL_DAYS: '3',
    WORKSPACE_MAX_LIFETIME_DAYS: '14',
    WORKSPACE_TOMBSTONE_DAYS: '10',
    WORKSPACE_LEASE_HEARTBEAT_MS: '10000',
    WORKSPACE_LEASE_TTL_MS: '60000',
    WORKSPACE_SNAPSHOT_MAX_BYTES: '1048576',
  });
  assert.equal(custom.idleTtlMs, 3 * DAY_MS);
  assert.equal(custom.maxLifetimeMs, 14 * DAY_MS);
  assert.equal(custom.tombstoneTtlMs, 10 * DAY_MS);
  assert.equal(custom.leaseHeartbeatMs, 10_000);
  assert.equal(custom.leaseTtlMs, 60_000);
  assert.equal(custom.maxSnapshotBytes, 1_048_576);

  assert.throws(
    () => parseWorkspaceConfig({ WORKSPACE_LEASE_HEARTBEAT_MS: '120000', WORKSPACE_LEASE_TTL_MS: '120000' }),
    /must be smaller/,
  );
  assert.throws(() => parseWorkspaceConfig({ WORKSPACE_IDLE_TTL_DAYS: '0' }), /positive integer/);
});

test('WorkspaceService enforces ownership, busy leases, parent verifyLease, repo re-check, snapshot_too_large, TTL, and tombstones', async () => {
  let clock = 1_700_000_000_000;
  const stores = createMemoryOrchestratorStores({ now: () => clock });
  let repoAllowed = true;
  const service = new WorkspaceService({
    workspaces: stores.workspaces,
    patches: stores.patches,
    now: () => clock,
    config: {
      idleTtlMs: 7 * DAY_MS,
      maxLifetimeMs: 30 * DAY_MS,
      tombstoneTtlMs: 30 * DAY_MS,
      leaseTtlMs: 120_000,
      leaseHeartbeatMs: 30_000,
      maxSnapshotBytes: 256,
    },
    checkRepoAccess: async () => repoAllowed,
  });

  // 1. Create workspace with initial lease.
  const created = await service.create({
    owner: 'user:default/alice',
    repo: 'org/app',
    baseBranch: 'main',
    holder: 'chain-1',
  });
  assert.match(created.workspace.id, /^ws-[a-f0-9]{32}$/);
  assert.ok(created.lease);
  assert.match(created.lease.leaseId, /^lease-[a-f0-9]{32}$/);

  // 2. Owner isolation: another user gets workspace_not_found (never leaks existence).
  await assert.rejects(
    service.inspect(created.workspace.id, 'user:default/bob'),
    err => isWorkspaceError(err, 'workspace_not_found'),
  );
  await assert.rejects(
    service.claimLease({ workspaceId: created.workspace.id, owner: 'user:default/bob', holder: 'chain-bob' }),
    err => isWorkspaceError(err, 'workspace_not_found'),
  );

  // 3. Another chain claiming a leased workspace gets workspace_busy.
  await assert.rejects(
    service.claimLease({ workspaceId: created.workspace.id, owner: 'user:default/alice', holder: 'chain-2' }),
    err => isWorkspaceError(err, 'workspace_busy'),
  );

  // 4. Parent-delegated child verifies lease without claiming (no workspace_busy).
  const verified = await service.verifyLease({
    workspaceId: created.workspace.id,
    owner: 'user:default/alice',
    leaseId: created.lease.leaseId,
  });
  assert.equal(verified.lease.leaseId, created.lease.leaseId);

  // Wrong leaseId fails with workspace_lease_lost.
  await assert.rejects(
    service.verifyLease({
      workspaceId: created.workspace.id,
      owner: 'user:default/alice',
      leaseId: `lease-${'0'.repeat(32)}`,
    }),
    err => isWorkspaceError(err, 'workspace_lease_lost'),
  );

  // 5. Heartbeat extends lease and slides idle expiry.
  clock += 60_000;
  const renewed = await service.heartbeatLease({
    workspaceId: created.workspace.id,
    owner: 'user:default/alice',
    leaseId: created.lease.leaseId,
    sandboxQueue: 'agent-sandbox-0',
    worktreePath: '/workspace/sessions/k/t1',
  });
  assert.equal(renewed.expiresAt, clock + 120_000);
  assert.equal(renewed.sandboxQueue, 'agent-sandbox-0');

  // A sandbox renewal, or one by a child on its parent's lease, never shortens a longer TTL. The owner may.
  const target = { workspaceId: created.workspace.id, owner: 'user:default/alice', leaseId: created.lease.leaseId };
  const longExpiry = (await service.heartbeatLease({ ...target, leaseTtlMs: 25 * 60_000 })).expiresAt;
  assert.equal(longExpiry, clock + 25 * 60_000);
  assert.equal((await service.keepLeaseAlive(target)).expiresAt, longExpiry);
  assert.equal((await service.heartbeatLease({ ...target, keepLonger: true })).expiresAt, longExpiry);
  assert.equal((await service.heartbeatLease(target)).expiresAt, clock + 120_000);
  clock += 60_000;
  assert.equal((await service.keepLeaseAlive(target)).expiresAt, clock + 120_000);

  // 6. Save first snapshot, then attempt oversized snapshot -> snapshot_too_large preserves previous snapshot.
  const snap1Bytes = Buffer.from('gzip-snapshot-v1');
  const afterSnap1 = await service.saveSnapshotBlob({
    workspaceId: created.workspace.id,
    owner: 'user:default/alice',
    leaseId: created.lease.leaseId,
    archive: snap1Bytes,
    kind: 'git',
    repo: 'org/app',
    baseBranch: 'main',
    baseCommit: 'abc1234',
    opencodeSessionId: 'ses_turn1',
  });
  assert.equal(afterSnap1.latestSnapshot?.opencodeSessionId, 'ses_turn1');

  await assert.rejects(
    service.saveSnapshotBlob({
      workspaceId: created.workspace.id,
      owner: 'user:default/alice',
      leaseId: created.lease.leaseId,
      archive: Buffer.alloc(300, 0x41),
      kind: 'git',
    }),
    err => isWorkspaceError(err, 'snapshot_too_large'),
  );
  const preserved = await service.readLatestSnapshot(created.workspace.id, 'user:default/alice');
  assert.ok(preserved);
  assert.deepEqual(preserved.archive, snap1Bytes);
  assert.equal(preserved.meta.opencodeSessionId, 'ses_turn1');

  // 7. Release lease, then re-claim with revoked repo access -> workspace_repo_denied.
  await service.releaseLease({
    workspaceId: created.workspace.id,
    owner: 'user:default/alice',
    leaseId: created.lease.leaseId,
  });
  repoAllowed = false;
  await assert.rejects(
    service.claimLease({ workspaceId: created.workspace.id, owner: 'user:default/alice', holder: 'chain-2' }),
    err => isWorkspaceError(err, 'workspace_repo_denied'),
  );
  repoAllowed = true;

  // Re-claim succeeds once access is restored.
  const reclaimed = await service.claimLease({
    workspaceId: created.workspace.id,
    owner: 'user:default/alice',
    holder: 'chain-2',
  });
  assert.equal(reclaimed.workspace.latestSnapshot?.opencodeSessionId, 'ses_turn1');
  await service.releaseLease({
    workspaceId: created.workspace.id,
    owner: 'user:default/alice',
    leaseId: reclaimed.lease.leaseId,
  });

  // 8. Idle expiry -> transitions to expired tombstone (returns workspace_expired).
  clock += 7 * DAY_MS + 1;
  const swept1 = await service.sweep(clock);
  assert.equal(swept1.expired, 1);
  assert.equal(swept1.expiredSnapshotIds.length, 1);

  const tombstone = await service.inspect(created.workspace.id, 'user:default/alice');
  assert.equal(tombstone.status, 'expired');
  await assert.rejects(
    service.claimLease({ workspaceId: created.workspace.id, owner: 'user:default/alice', holder: 'chain-3' }),
    err => isWorkspaceError(err, 'workspace_expired'),
  );

  // 9. Tombstone retained for 30 days, then purged completely -> workspace_not_found.
  clock += 30 * DAY_MS + 1;
  const swept2 = await service.sweep(clock);
  assert.equal(swept2.purgedTombstones, 1);
  await assert.rejects(
    service.inspect(created.workspace.id, 'user:default/alice'),
    err => isWorkspaceError(err, 'workspace_not_found'),
  );

  // 10. Destroy active idle workspace -> workspace_destroyed tombstone; busy workspace refuses destroy.
  const ws2 = await service.create({ owner: 'user:default/alice', holder: 'chain-active' });
  await assert.rejects(
    service.destroy({ workspaceId: ws2.workspace.id, owner: 'user:default/alice' }),
    err => isWorkspaceError(err, 'workspace_busy'),
  );
  await service.releaseLease({
    workspaceId: ws2.workspace.id,
    owner: 'user:default/alice',
    leaseId: ws2.lease!.leaseId,
  });
  const destroyed = await service.destroy({ workspaceId: ws2.workspace.id, owner: 'user:default/alice' });
  assert.equal(destroyed.status, 'destroyed');
  await assert.rejects(
    service.claimLease({ workspaceId: ws2.workspace.id, owner: 'user:default/alice', holder: 'chain-x' }),
    err => isWorkspaceError(err, 'workspace_destroyed'),
  );

  // 11. Hard admin lifetime (30d) expires a workspace even with continuous heartbeats.
  const ws3 = await service.create({ owner: 'user:default/alice', holder: 'long-chain' });
  clock += 30 * DAY_MS + 1;
  await assert.rejects(
    service.heartbeatLease({
      workspaceId: ws3.workspace.id,
      owner: 'user:default/alice',
      leaseId: ws3.lease!.leaseId,
    }),
    err => isWorkspaceError(err, 'workspace_expired'),
  );

  await stores.close();
});

test('the default repository check applies the readable list also when repository access is off', async () => {
  const saved = { list: process.env.GIT_ALLOWED_REPOS, access: process.env.REPO_ACCESS_ENABLED };
  delete process.env.REPO_ACCESS_ENABLED;
  process.env.GIT_ALLOWED_REPOS = 'octo/kept';
  try {
    const stores = createMemoryOrchestratorStores();
    const service = new WorkspaceService({ workspaces: stores.workspaces, patches: stores.patches });
    const { workspace } = await service.create({ owner: 'user:default/alice', repo: 'octo/removed', baseBranch: 'main' });
    await assert.rejects(
      service.claimLease({ workspaceId: workspace.id, owner: 'user:default/alice', holder: 'wf/1' }),
      (error: unknown) => isWorkspaceError(error, 'workspace_repo_denied'),
    );
  } finally {
    for (const [key, value] of Object.entries({ GIT_ALLOWED_REPOS: saved.list, REPO_ACCESS_ENABLED: saved.access })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('LlmProxy serves workspace snapshot upload/download with auth, ownership, and 413 snapshot_too_large', async () => {
  const stores = createMemoryOrchestratorStores();
  const service = new WorkspaceService({
    workspaces: stores.workspaces,
    patches: stores.patches,
    config: { maxSnapshotBytes: 128 },
  });
  const aliceRun = await stores.runs.register({
    runId: 'wf-alice/1',
    trigger: 'user',
    initiator: 'user:default/alice',
    verified: true,
    upstreams: [],
    maxTokens: 1000,
    ttlMs: 60_000,
  });
  const bobRun = await stores.runs.register({
    runId: 'wf-bob/1',
    trigger: 'user',
    initiator: 'user:default/bob',
    verified: true,
    upstreams: [],
    maxTokens: 1000,
    ttlMs: 60_000,
  });
  const resolveOwner = async (runId: string) => {
    const run = await stores.runs.find(runId, { includeExpired: true });
    if (!run || !run.verified || !run.initiator) throw new WorkspaceError('workspace_not_found', 'missing owner');
    return run.initiator;
  };
  const proxy = new LlmProxy({
    upstreamBaseUrl: 'http://127.0.0.1:1/v1',
    upstreamKey: 'sk-test',
    model: 'test',
    runKeyStore: stores.runKeys,
    workspaceSnapshots: {
      maxBytes: 128,
      save: async ({ runId, workspaceId, leaseId, data }) => {
        const owner = await resolveOwner(runId);
        await service.verifyLease({ workspaceId, owner, leaseId });
        return service.storeSnapshotBlob(data);
      },
      readLatest: async ({ runId, workspaceId }) => {
        const owner = await resolveOwner(runId);
        const latest = await service.readLatestSnapshot(workspaceId, owner);
        return latest?.archive;
      },
    },
  });
  const port = await proxy.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    const aliceKey = await proxy.issue(aliceRun.runId, 60_000, 1000);
    const bobKey = await proxy.issue(bobRun.runId, 60_000, 1000);
    const { workspace, lease } = await service.create({ owner: 'user:default/alice', holder: 'wf-alice/1' });

    // Oversized upload returns 413 with code snapshot_too_large.
    const tooBig = await fetch(`${base}/workspaces/${workspace.id}/snapshots`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${aliceKey}`,
        'x-workspace-lease-id': lease!.leaseId,
        'content-type': 'application/gzip',
      },
      body: Buffer.alloc(200, 0x55),
    });
    assert.equal(tooBig.status, 413);
    const tooBigJson = (await tooBig.json()) as { error?: { code?: string } };
    assert.equal(tooBigJson.error?.code, 'snapshot_too_large');

    // Valid upload returns 201 PatchRef.
    const payload = Buffer.from('gzip-bytes-ok');
    const uploaded = await fetch(`${base}/workspaces/${workspace.id}/snapshots`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${aliceKey}`,
        'x-workspace-lease-id': lease!.leaseId,
        'content-type': 'application/gzip',
      },
      body: payload,
    });
    assert.equal(uploaded.status, 201);
    const patchRef = (await uploaded.json()) as { id: string; bytes: number; sha256: string };
    await service.commitSnapshot({
      workspaceId: workspace.id,
      owner: 'user:default/alice',
      leaseId: lease!.leaseId,
      snapshot: {
        patchRef,
        kind: 'scratch',
        compression: 'gzip',
        createdAt: Date.now(),
      },
    });

    // Alice downloads her latest snapshot; Bob gets 404 (owner isolation).
    const aliceGet = await fetch(`${base}/workspaces/${workspace.id}/snapshots/latest`, {
      headers: { authorization: `Bearer ${aliceKey}` },
    });
    assert.equal(aliceGet.status, 200);
    assert.deepEqual(Buffer.from(await aliceGet.arrayBuffer()), payload);

    const bobGet = await fetch(`${base}/workspaces/${workspace.id}/snapshots/latest`, {
      headers: { authorization: `Bearer ${bobKey}` },
    });
    assert.equal(bobGet.status, 404);
  } finally {
    await proxy.close();
    await stores.close();
  }
});

test('readInput accepts scratch-only workspace runs without repo/baseBranch and validates leaseId dependency', () => {
  const scratch = readInput([
    {
      role: 'coder',
      workspaceKey: 'scratch-demo',
      spec: 'draft notes in empty workspace',
      workspace: { scratch: true },
    },
  ]);
  assert.equal(scratch.repo, '');
  assert.equal(scratch.baseBranch, '');
  assert.deepEqual(scratch.workspace, { scratch: true });

  assert.throws(
    () =>
      readInput([
        {
          role: 'coder',
          workspaceKey: 'k',
          repo: 'o/r',
          baseBranch: 'main',
          spec: 'x',
          workspace: { leaseId: `lease-${'a'.repeat(32)}` },
        },
      ]),
    /requires workspace\.workspaceId/,
  );

  // leaseId without existingHandle must fail so child runs cannot create and discard a disconnected worktree.
  assert.throws(
    () =>
      readInput([
        {
          role: 'coder',
          workspaceKey: 'k',
          repo: 'o/r',
          baseBranch: 'main',
          spec: 'x',
          workspace: {
            workspaceId: `ws-${'a'.repeat(32)}`,
            leaseId: `lease-${'b'.repeat(32)}`,
          },
        },
      ]),
    /requires workspace\.existingHandle/,
  );

  // leaseId with existingHandle missing sandboxQueue must also fail.
  assert.throws(
    () =>
      readInput([
        {
          role: 'coder',
          workspaceKey: 'k',
          repo: 'o/r',
          baseBranch: 'main',
          spec: 'x',
          workspace: {
            workspaceId: `ws-${'a'.repeat(32)}`,
            leaseId: `lease-${'b'.repeat(32)}`,
            existingHandle: { id: 'h1', path: '/workspace/sessions/k/t1', sha: '' },
          },
        },
      ]),
    /requires workspace\.existingHandle.*sandboxQueue/,
  );
});

test('runCodeAgentWorkflow handles scratch workspace, parent-delegated lease + handle binding, snapshot failure preservation, and workspace_lost without retry', async () => {
  const stores = createMemoryOrchestratorStores();
  const service = new WorkspaceService({ workspaces: stores.workspaces, patches: stores.patches });
  const activities = orchestratorActivities(
    undefined,
    'http://orchestrator:8080/v1',
    {
      async verify(args) {
        return {
          verified: true,
          jti: 'jti-1',
          requestedBy: args.requestedBy ?? 'user:default/alice',
          approvedBy: args.approvedBy ?? 'user:default/alice',
          expiresAt: '2099-01-01T00:00:00Z',
        };
      },
    },
    stores.patches,
    undefined,
    {},
    undefined,
    stores.runs,
    undefined,
    undefined,
    service,
  );

  const makeDeps = (sandboxProvider: FakeSandboxProvider): CodeAgentWorkflowDeps => ({
    orchestrator: {
      verifyGrant: activities.verifyGrant,
      issueRunKey: async () => ({ key: 'rk-1', baseUrl: 'http://orchestrator:8080/v1' }),
      sourceFor: async () => ({}),
      revokeRunKey: async () => ({ usedTokens: 100 }),
      acceptTicket: async () => ({ accepted: false }),
      refreshUserTicket: async () => ({ ok: true }),
      reauthStatus: async () => ({ trigger: 'automatic' }),
      acceptReauthTicket: async () => ({ accepted: false }),
      clearReauth: async () => {},
      pendingWriteApprovals: async () => ({ pending: [] }),
      decideWriteApprovals: async () => ({ updated: 0 }),
      clearAddedRepos: async () => {},
      createWorkspace: activities.createWorkspace,
      claimWorkspaceLease: activities.claimWorkspaceLease,
      verifyWorkspaceLease: activities.verifyWorkspaceLease,
      heartbeatWorkspaceLease: activities.heartbeatWorkspaceLease,
      commitWorkspaceSnapshot: activities.commitWorkspaceSnapshot,
      releaseWorkspaceLease: activities.releaseWorkspaceLease,
    },
    git: {
      pushAndOpenPR: async () => {
        throw new Error('pushAndOpenPR must not run in scratch-only mode');
      },
      countAgentRevisions: async () => 0,
    },
    sandboxProvider,
    workflowInfo: () => ({ workflowId: 'wf-ws-1', runId: 'run-ws-0001' }),
    nonCancellable: fn => fn(),
  });

  // Case 1: Scratch workspace standalone -> creates workspace, snapshots on completion, releases lease.
  const scratchSandbox = new FakeSandboxProvider({
    execResult: { summary: 'notes ready', artifacts: [], sessionId: 'ses_scratch_1' },
  });
  const scratchResult = await runCodeAgentWorkflow(
    [
      {
        role: 'coder',
        workspaceKey: 'alice',
        spec: 'create scratch draft',
        delegation: { requestedBy: 'user:default/alice' },
        workspace: { scratch: true },
      },
    ],
    makeDeps(scratchSandbox),
  );
  assert.ok(scratchResult.workspaceId);
  assert.equal(scratchResult.sessionId, 'ses_scratch_1');
  assert.equal(scratchSandbox.created[0]?.scratch, true);
  assert.equal(scratchSandbox.snapshotted.length, 1);
  assert.equal(scratchSandbox.snapshotted[0]?.input.sessionId, 'ses_scratch_1');
  assert.equal(scratchSandbox.killed.length, 1);
  const inspected = await service.inspect(scratchResult.workspaceId!, 'user:default/alice');
  assert.equal(inspected.lease, null, 'standalone run releases its lease');
  assert.equal(inspected.latestSnapshot?.opencodeSessionId, 'ses_scratch_1');

  // Case 2: Parent workflow delegates lease + existingHandle to child -> child uses verifyLease (no workspace_busy),
  // verifies handle binding, passes -s <sessionId>, does NOT release parent's lease, does NOT kill parent's handle.
  const parentClaim = await service.claimLease({
    workspaceId: scratchResult.workspaceId!,
    owner: 'user:default/alice',
    holder: 'delegation-parent-1',
    sandboxQueue: 'agent-sandbox-0',
    worktreePath: '/workspace/sessions/alice/task0',
  });
  const childSandbox = new FakeSandboxProvider({
    execResult: { summary: 'step 2 done', artifacts: [], sessionId: 'ses_scratch_1' },
  });
  const childResult = await runCodeAgentWorkflow(
    [
      {
        role: 'researcher',
        workspaceKey: 'alice',
        spec: 'inspect scratch draft',
        delegation: { requestedBy: 'user:default/alice' },
        workspace: {
          workspaceId: scratchResult.workspaceId!,
          leaseId: parentClaim.lease.leaseId,
          scratch: true,
          existingHandle: {
            id: 'agent-sandbox-0/alice/task0',
            path: '/workspace/sessions/alice/task0',
            sha: '',
            sandboxQueue: 'agent-sandbox-0',
          },
        },
      },
    ],
    makeDeps(childSandbox),
  );
  assert.equal(childResult.summary, 'step 2 done');
  assert.equal(childSandbox.created.length, 0, 'child reuses parent existingHandle');
  assert.equal(childSandbox.executed[0]?.input.sessionId, 'ses_scratch_1');
  assert.equal(childSandbox.executed[0]?.input.expectExistingWorktree, true);
  assert.equal(childSandbox.snapshotted.length, 0, 'child leaves chain-end snapshot to parent');
  assert.equal(childSandbox.killed.length, 0, 'child leaves parent handle alive');
  const stillLeased = await service.inspect(scratchResult.workspaceId!, 'user:default/alice');
  assert.equal(stillLeased.lease?.leaseId, parentClaim.lease.leaseId, 'parent lease stays held');

  // Case 2b: Delegated child with mismatched existingHandle.path or sandboxQueue is rejected with workspace_lease_lost.
  const hijackSandbox = new FakeSandboxProvider({
    execResult: { summary: 'should never run', artifacts: [] },
  });
  await assert.rejects(
    runCodeAgentWorkflow(
      [
        {
          role: 'researcher',
          workspaceKey: 'alice',
          spec: 'try pointing at another user worktree',
          delegation: { requestedBy: 'user:default/alice' },
          workspace: {
            workspaceId: scratchResult.workspaceId!,
            leaseId: parentClaim.lease.leaseId,
            scratch: true,
            existingHandle: {
              id: 'agent-sandbox-0/bob/secret',
              path: '/workspace/sessions/bob/secret',
              sha: '',
              sandboxQueue: 'agent-sandbox-0',
            },
          },
        },
      ],
      makeDeps(hijackSandbox),
    ),
    err => err instanceof ApplicationFailure && err.type === 'workspace_lease_lost',
  );
  assert.equal(hijackSandbox.executed.length, 0, 'mismatched existingHandle must not execute');

  await assert.rejects(
    runCodeAgentWorkflow(
      [
        {
          role: 'researcher',
          workspaceKey: 'alice',
          spec: 'try wrong sandboxQueue',
          delegation: { requestedBy: 'user:default/alice' },
          workspace: {
            workspaceId: scratchResult.workspaceId!,
            leaseId: parentClaim.lease.leaseId,
            scratch: true,
            existingHandle: {
              id: 'agent-sandbox-9/alice/task0',
              path: '/workspace/sessions/alice/task0',
              sha: '',
              sandboxQueue: 'agent-sandbox-9',
            },
          },
        },
      ],
      makeDeps(hijackSandbox),
    ),
    err => err instanceof ApplicationFailure && err.type === 'workspace_lease_lost',
  );
  assert.equal(hijackSandbox.executed.length, 0, 'mismatched sandboxQueue must not execute');

  // Case 3: In-progress worktree lost -> fails immediately with workspace_lost (no retry), preserves previous snapshot.
  const lostSandbox = new FakeSandboxProvider({
    execResult: async () => {
      throw ApplicationFailure.nonRetryable('worktree gone', 'workspace_lost');
    },
  });
  await assert.rejects(
    runCodeAgentWorkflow(
      [
        {
          role: 'coder',
          workspaceKey: 'alice',
          spec: 'continue on lost pod',
          delegation: { requestedBy: 'user:default/alice' },
          workspace: {
            workspaceId: scratchResult.workspaceId!,
            leaseId: parentClaim.lease.leaseId,
            scratch: true,
            existingHandle: {
              id: 'agent-sandbox-0/alice/task0',
              path: '/workspace/sessions/alice/task0',
              sha: '',
              sandboxQueue: 'agent-sandbox-0',
            },
          },
        },
      ],
      makeDeps(lostSandbox),
    ),
    err => isWorkspaceLostError(err) && /coder round 1/.test((err as Error).message),
  );
  assert.equal(lostSandbox.executed.length, 1, 'must not auto-retry on workspace_lost');
  const afterLost = await service.inspect(scratchResult.workspaceId!, 'user:default/alice');
  assert.equal(afterLost.latestSnapshot?.opencodeSessionId, 'ses_scratch_1', 'previous snapshot preserved');

  await service.releaseLease({
    workspaceId: scratchResult.workspaceId!,
    owner: 'user:default/alice',
    leaseId: parentClaim.lease.leaseId,
  });

  // Case 4: Snapshot fails with snapshot_too_large -> previous snapshot preserved and lease still released.
  const failingSnapSandbox = new FakeSandboxProvider({
    execResult: { summary: 'step 3 ok', artifacts: [], sessionId: 'ses_scratch_3' },
    snapshotResult: async () => {
      throw ApplicationFailure.nonRetryable('too large', 'snapshot_too_large');
    },
  });
  const res4 = await runCodeAgentWorkflow(
    [
      {
        role: 'researcher',
        workspaceKey: 'alice',
        spec: 'run with failing snapshot',
        delegation: { requestedBy: 'user:default/alice' },
        workspace: { workspaceId: scratchResult.workspaceId!, scratch: true },
      },
    ],
    makeDeps(failingSnapSandbox),
  );
  assert.equal(res4.summary, 'step 3 ok');
  const afterTooLarge = await service.inspect(scratchResult.workspaceId!, 'user:default/alice');
  assert.equal(afterTooLarge.lease, null, 'lease still released after snapshot failure');
  assert.equal(afterTooLarge.latestSnapshot?.opencodeSessionId, 'ses_scratch_1', 'previous snapshot kept');

  await stores.close();
});

test('long 5-minute exec renews workspace lease via sandbox HTTP heartbeat endpoint without adding workflow heartbeat loops', async () => {
  let clock = Date.now();
  const stores = createMemoryOrchestratorStores({ now: () => clock });
  const service = new WorkspaceService({
    workspaces: stores.workspaces,
    patches: stores.patches,
    now: () => clock,
    config: {
      leaseTtlMs: 120_000,
      leaseHeartbeatMs: 30_000,
    },
  });
  const resolveOwner = async (runId: string) => {
    const run = await stores.runs.find(runId, { includeExpired: true });
    if (!run || !run.verified || !run.initiator) throw new WorkspaceError('workspace_not_found', 'missing owner');
    return run.initiator;
  };
  const proxy = new LlmProxy({
    upstreamBaseUrl: 'http://127.0.0.1:1/v1',
    upstreamKey: 'sk-test',
    model: 'test',
    now: () => clock,
    runKeyStore: stores.runKeys,
    workspaceSnapshots: {
      save: async ({ runId, workspaceId, leaseId, data }) => {
        const owner = await resolveOwner(runId);
        await service.verifyLease({ workspaceId, owner, leaseId });
        return service.storeSnapshotBlob(data);
      },
      readLatest: async ({ runId, workspaceId }) => {
        const owner = await resolveOwner(runId);
        const latest = await service.readLatestSnapshot(workspaceId, owner);
        return latest?.archive;
      },
      heartbeat: async ({ runId, workspaceId, leaseId }) => {
        const owner = await resolveOwner(runId);
        return service.keepLeaseAlive({ workspaceId, owner, leaseId });
      },
    },
  });
  const port = await proxy.listen(0, '127.0.0.1');
  const publicUrl = `http://127.0.0.1:${port}/v1`;
  const activities = orchestratorActivities(
    proxy,
    publicUrl,
    {
      async verify(args) {
        return {
          verified: true,
          jti: 'jti-long',
          requestedBy: args.requestedBy ?? 'user:default/alice',
          approvedBy: args.approvedBy ?? 'user:default/alice',
          expiresAt: '2099-01-01T00:00:00Z',
        };
      },
    },
    stores.patches,
    undefined,
    {},
    undefined,
    stores.runs,
    undefined,
    undefined,
    service,
  );

  let workflowHeartbeatCount = 0;
  let httpHeartbeatCount = 0;
  let capturedWorkspaceId = '';
  let busyCheckedAt3Min = false;

  const sandbox = new FakeSandboxProvider({
    execResult: async (_handle, input) => {
      assert.ok(input.workspaceLease?.heartbeatUrl, 'sandbox activity receives workspaceLease heartbeatUrl');
      assert.equal(input.workspaceLease?.intervalMs, 30_000);
      const beatsBeforeExec = workflowHeartbeatCount;
      // Simulate a 5-minute activity (10 x 30s intervals) where only the sandbox sends HTTP heartbeats.
      for (let step = 1; step <= 10; step++) {
        clock += 30_000;
        const resp: Response = await fetch(input.workspaceLease!.heartbeatUrl, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${input.workspaceLease!.runKey}`,
            'x-workspace-lease-id': input.workspaceLease!.leaseId,
          },
        });
        assert.equal(resp.status, 200);
        httpHeartbeatCount += 1;

        // At 3 minutes (180s > 120s TTL), verify another holder is still blocked with workspace_busy.
        if (step === 6) {
          await assert.rejects(
            service.claimLease({
              workspaceId: capturedWorkspaceId,
              owner: 'user:default/alice',
              holder: 'rival-chain',
            }),
            err => isWorkspaceError(err, 'workspace_busy'),
          );
          busyCheckedAt3Min = true;
        }
      }
      assert.equal(
        workflowHeartbeatCount,
        beatsBeforeExec,
        'no duplicate workflow heartbeatWorkspaceLease activities during exec',
      );
      return { summary: 'finished 5-min run', artifacts: [], sessionId: 'ses_long_1' };
    },
  });

  try {
    const result = await runCodeAgentWorkflow(
      [
        {
          role: 'researcher',
          workspaceKey: 'alice',
          spec: 'run 5-minute analysis',
          delegation: { requestedBy: 'user:default/alice' },
          workspace: { scratch: true },
        },
      ],
      {
        orchestrator: {
          verifyGrant: activities.verifyGrant,
          issueRunKey: activities.issueRunKey,
          sourceFor: async () => ({}),
          revokeRunKey: activities.revokeRunKey,
          acceptTicket: async () => ({ accepted: false }),
          refreshUserTicket: async () => ({ ok: true }),
          reauthStatus: async () => ({ trigger: 'automatic' }),
          acceptReauthTicket: async () => ({ accepted: false }),
          clearReauth: async () => {},
          pendingWriteApprovals: async () => ({ pending: [] }),
          decideWriteApprovals: async () => ({ updated: 0 }),
          clearAddedRepos: async () => {},
          createWorkspace: async args => {
            const res = await activities.createWorkspace!(args);
            capturedWorkspaceId = res.workspace.id;
            return res;
          },
          claimWorkspaceLease: activities.claimWorkspaceLease,
          verifyWorkspaceLease: activities.verifyWorkspaceLease,
          heartbeatWorkspaceLease: async args => {
            workflowHeartbeatCount += 1;
            return activities.heartbeatWorkspaceLease!(args);
          },
          commitWorkspaceSnapshot: activities.commitWorkspaceSnapshot,
          releaseWorkspaceLease: activities.releaseWorkspaceLease,
        },
        git: {
          pushAndOpenPR: async () => {
            throw new Error('unexpected push');
          },
          countAgentRevisions: async () => 0,
        },
        sandboxProvider: sandbox,
        workflowInfo: () => ({ workflowId: 'wf-long', runId: 'run-long-1' }),
        nonCancellable: fn => fn(),
      },
    );

    assert.equal(result.summary, 'finished 5-min run');
    assert.equal(busyCheckedAt3Min, true);
    assert.equal(httpHeartbeatCount, 10);
    assert.equal(sandbox.snapshotted.length, 1, 'snapshot succeeded without workspace_lease_lost');
    const finalWs = await service.inspect(capturedWorkspaceId, 'user:default/alice');
    assert.equal(finalWs.lease, null);
    assert.equal(finalWs.latestSnapshot?.opencodeSessionId, 'ses_long_1');
  } finally {
    await proxy.close();
    await stores.close();
  }
});

test('runCodeAgentWorkflow renews wait leases on a coarse 10m interval with bounded 25m TTL (surviving a single failed renewal), restores short TTL on answer and write-approval/repo-access timeouts, releases within 25m on force-terminate, and captures snapshots on all wait exits', async () => {
  type WaitScenario =
    | 'human-timeout'
    | 'human-answer'
    | 'human-answer-transient-failure'
    | 'human-stop'
    | 'human-cancel'
    | 'reauth-stop'
    | 'write-approval-stop'
    | 'write-approval-timeout'
    | 'repo-access-timeout';

  async function runScenario(scenario: WaitScenario) {
    let clock = 1_760_000_000_000;
    const stores = createMemoryOrchestratorStores({ now: () => clock });
    const service = new WorkspaceService({
      workspaces: stores.workspaces,
      patches: stores.patches,
      now: () => clock,
      config: {
        leaseTtlMs: 120_000,
        leaseHeartbeatMs: 30_000,
      },
    });
    const activities = orchestratorActivities(
      undefined,
      'http://orchestrator:8080/v1',
      {
        async verify(args) {
          return {
            verified: true,
            jti: `jti-${scenario}`,
            requestedBy: args.requestedBy ?? 'user:default/alice',
            approvedBy: args.approvedBy ?? 'user:default/alice',
            expiresAt: '2099-01-01T00:00:00Z',
          };
        },
      },
      stores.patches,
      undefined,
      {},
      undefined,
      stores.runs,
      undefined,
      undefined,
      service,
    );

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    let capturedWorkspaceId = '';
    const heartbeatCalls: Array<{ leaseTtlMs?: number; expiresAt: number }> = [];
    let busyDuringWaitChecked = false;
    let busyAfterMissedRenewalChecked = false;
    const issuedTokenCaps: number[] = [];
    let keyCounter = 0;
    let revokedCount = 0;
    let conditionCalls = 0;
    let execCount = 0;
    let failedWaitRenewals = 0;
    let waitHeartbeatAttempts = 0;
    const conditionTimeouts: number[] = [];

    const runtime: WaitRuntime = {
      patched: () => true,
      upsertSearchAttributes: () => {},
      setHandler: (def, handler) => {
        handlers.set(def.name, handler);
      },
      now: () => clock,
      sleep: async () => {},
      condition: async (isDone, timeoutMs = 10 * 60_000) => {
        conditionCalls += 1;
        conditionTimeouts.push(timeoutMs);
        if (scenario === 'human-cancel') {
          throw new CancelledFailure('workflow cancelled during human wait');
        }
        clock += timeoutMs;
        if (scenario === 'human-timeout') {
          // 10-minute ticks across a 23h wait: check at 12h (tick 72) that lease is still busy.
          if (conditionCalls === 72) {
            await assert.rejects(
              service.claimLease({
                workspaceId: capturedWorkspaceId,
                owner: 'user:default/alice',
                holder: 'rival-during-wait',
              }),
              err => isWorkspaceError(err, 'workspace_busy'),
            );
            busyDuringWaitChecked = true;
          }
          return isDone();
        }
        if (scenario === 'write-approval-timeout' || scenario === 'repo-access-timeout') {
          return isDone();
        }
        if (scenario === 'human-answer' || scenario === 'human-answer-transient-failure') {
          if (scenario === 'human-answer-transient-failure' && conditionCalls === 2) {
            // Tick 1 at 10m failed to renew; at 20m (before tick 2 renews), the 25m lease must still be valid.
            await assert.rejects(
              service.claimLease({
                workspaceId: capturedWorkspaceId,
                owner: 'user:default/alice',
                holder: 'rival-after-missed-renewal',
              }),
              err => isWorkspaceError(err, 'workspace_busy'),
            );
            busyAfterMissedRenewalChecked = true;
          }
          if (conditionCalls < 3) return isDone();
          await assert.rejects(
            service.claimLease({
              workspaceId: capturedWorkspaceId,
              owner: 'user:default/alice',
              holder: 'rival-during-wait',
            }),
            err => isWorkspaceError(err, 'workspace_busy'),
          );
          busyDuringWaitChecked = true;
          const answer = handlers.get('humanAnswer');
          assert.ok(answer, 'humanAnswer handler must be registered');
          answer({ answer: 'use port 8080', answeredBy: 'user:default/alice' });
          return isDone();
        }
        // For stop scenarios, invoke stopRun update on the first tick.
        const stop = handlers.get('stopRun');
        assert.ok(stop, 'stopRun handler must be registered');
        stop({ reason: 'user stopped while waiting', stoppedBy: 'user:default/alice' });
        return isDone();
      },
      log: { info: () => {}, warn: () => {} },
    };

    const resumesIntoRound2 =
      scenario === 'human-answer' ||
      scenario === 'human-answer-transient-failure' ||
      scenario === 'write-approval-timeout' ||
      scenario === 'repo-access-timeout';

    const sandbox = new FakeSandboxProvider({
      execResult: async () => {
        execCount += 1;
        if (resumesIntoRound2 && execCount === 2) {
          return { summary: 'resumed and finished', artifacts: [], sessionId: `ses_${scenario}` };
        }
        return {
          summary: 'paused for input',
          artifacts: [],
          sessionId: `ses_${scenario}`,
          ...(scenario.startsWith('human-') ? { question: 'which port?' } : {}),
        };
      },
    });

    let writeApprovalPending = scenario === 'write-approval-stop' || scenario === 'write-approval-timeout';
    let repoAccessPending = scenario === 'repo-access-timeout';
    const invoke = () =>
      runCodeAgentWorkflow(
        [
          {
            role: 'coder',
            workspaceKey: 'alice',
            spec: `run ${scenario}`,
            delegation: {
              requestedBy: 'user:default/alice',
              ...(scenario === 'reauth-stop' ? { ticket: 'jwe-ticket-1' } : {}),
            },
            workspace: { scratch: true },
            humanAnswerTimeoutHours:
              scenario === 'write-approval-timeout' || scenario === 'repo-access-timeout' ? 1 : 23,
          },
        ],
        {
          orchestrator: {
            verifyGrant: activities.verifyGrant,
            issueRunKey: async args => {
              issuedTokenCaps.push(args.maxTokens);
              keyCounter += 1;
              return { key: `rk-${keyCounter}`, baseUrl: 'http://orchestrator:8080/v1' };
            },
            sourceFor: async () => ({}),
            revokeRunKey: async () => {
              revokedCount += 1;
              return { usedTokens: revokedCount === 1 ? 250 : 0 };
            },
            acceptTicket: async () => ({ accepted: scenario === 'reauth-stop' }),
            refreshUserTicket: async () => ({ ok: true }),
            reauthStatus: async () =>
              scenario === 'reauth-stop'
                ? {
                    trigger: 'user',
                    pending: { upstream: 'github', at: '2026-12-21T00:00:00Z' },
                  }
                : { trigger: 'automatic' },
            acceptReauthTicket: async () => ({ accepted: false }),
            clearReauth: async () => {},
            pendingWriteApprovals: async () => ({
              pending: writeApprovalPending
                ? [
                    {
                      id: 'wa-1',
                      upstream: 'jira',
                      tool: 'create_issue',
                      arguments: { title: 'x' },
                      requestedAt: '2026-12-21T00:00:00Z',
                      status: 'pending',
                    },
                  ]
                : [],
              ...(repoAccessPending
                ? {
                    repoAccess: [
                      {
                        id: 'ra-1',
                        repo: 'owner/lib',
                        branch: 'main',
                        reason: 'compare helpers',
                        requestedAt: '2026-12-21T00:00:00Z',
                      },
                    ],
                  }
                : {}),
            }),
            decideWriteApprovals: async () => {
              writeApprovalPending = false;
              repoAccessPending = false;
              return { updated: 1 };
            },
            clearAddedRepos: async () => {},
            createWorkspace: async args => {
              const res = await activities.createWorkspace!(args);
              capturedWorkspaceId = res.workspace.id;
              return res;
            },
            claimWorkspaceLease: activities.claimWorkspaceLease,
            verifyWorkspaceLease: activities.verifyWorkspaceLease,
            heartbeatWorkspaceLease: async args => {
              if (args.leaseTtlMs === 25 * 60_000) {
                waitHeartbeatAttempts += 1;
                // Fail the first periodic renewal tick (attempt #2, after initial wait-entry heartbeat #1).
                if (scenario === 'human-answer-transient-failure' && waitHeartbeatAttempts === 2) {
                  failedWaitRenewals += 1;
                  throw new Error('transient store outage');
                }
              }
              const lease = await activities.heartbeatWorkspaceLease!(args);
              heartbeatCalls.push({
                ...(args.leaseTtlMs !== undefined ? { leaseTtlMs: args.leaseTtlMs } : {}),
                expiresAt: lease.expiresAt,
              });
              return lease;
            },
            commitWorkspaceSnapshot: activities.commitWorkspaceSnapshot,
            releaseWorkspaceLease: activities.releaseWorkspaceLease,
          },
          git: {
            pushAndOpenPR: async () => {
              throw new Error('unexpected push');
            },
            countAgentRevisions: async () => 0,
          },
          sandboxProvider: sandbox,
          workflowInfo: () => ({ workflowId: `wf-${scenario}`, runId: `run-${scenario}` }),
          nonCancellable: fn => fn(),
          runtime,
        },
      );

    try {
      if (scenario === 'human-cancel') {
        await assert.rejects(invoke(), err => err instanceof CancelledFailure);
      } else {
        const out = await invoke();
        assert.equal(out.usedTokens, 250, `${scenario}: accumulated usedTokens must be preserved`);
      }

      // Wait heartbeats use bounded 25m TTL (never 12-24h) renewed on coarse 10m intervals (< half TTL).
      const waitBeats = heartbeatCalls.filter(c => c.leaseTtlMs === 25 * 60_000);
      assert.ok(waitBeats.length >= 1, `${scenario}: expected bounded 25m wait lease heartbeat`);
      assert.equal(
        heartbeatCalls.some(c => (c.leaseTtlMs ?? 0) > 25 * 60_000),
        false,
        `${scenario}: wait lease TTL must stay bounded at 25m`,
      );
      if (scenario === 'human-timeout') {
        assert.equal(conditionTimeouts[0], 10 * 60_000, 'coarse 10m wait renewal interval (not 30s)');
        assert.equal(conditionCalls, 23 * 6, '23h wait uses 138 coarse 10m ticks');
        assert.equal(busyDuringWaitChecked, true, 'lease stayed active 12h into 23h wait');
      }
      if (scenario === 'human-answer-transient-failure') {
        assert.equal(failedWaitRenewals, 1, 'simulated one failed wait lease renewal tick');
        assert.equal(busyAfterMissedRenewalChecked, true, 'lease remained valid past 20m after single failed renewal');
        assert.equal(busyDuringWaitChecked, true, 'lease remained valid after recovery tick at 30m');
      }
      if (resumesIntoRound2) {
        assert.equal(execCount, 2, `${scenario}: workflow resumed into round 2`);
        // Immediately after the last 25m wait heartbeat, the next heartbeat restores the short 2m TTL (leaseTtlMs undefined).
        let lastWaitIdx = -1;
        for (let i = 0; i < heartbeatCalls.length; i++) {
          if (heartbeatCalls[i].leaseTtlMs === 25 * 60_000) lastWaitIdx = i;
        }
        assert.ok(lastWaitIdx >= 0);
        assert.equal(
          heartbeatCalls[lastWaitIdx + 1]?.leaseTtlMs,
          undefined,
          `${scenario}: resuming from wait must restore normal short lease TTL`,
        );
      }

      // Every wait exit MUST capture & commit a snapshot and release the lease.
      assert.equal(sandbox.snapshotted.length, 1, `${scenario}: must capture snapshot on exit`);
      if (!resumesIntoRound2) {
        assert.equal(
          issuedTokenCaps[issuedTokenCaps.length - 1],
          0,
          `${scenario}: temporary upload key must have maxTokens=0`,
        );
      }
      const ws = await service.inspect(capturedWorkspaceId, 'user:default/alice');
      assert.equal(ws.lease, null, `${scenario}: lease must be released`);
      assert.ok(ws.latestSnapshot, `${scenario}: snapshot must be committed`);
    } finally {
      await stores.close();
    }
  }

  await runScenario('human-timeout');
  await runScenario('human-answer');
  await runScenario('human-answer-transient-failure');
  await runScenario('human-stop');
  await runScenario('human-cancel');
  await runScenario('reauth-stop');
  await runScenario('write-approval-stop');
  await runScenario('write-approval-timeout');
  await runScenario('repo-access-timeout');

  // Force-terminate / run-timeout during a 12h wait (no cleanup runs): bounded 25m wait lease expires
  // in 25 minutes so `destroy` (without force) succeeds instead of blocking for 12 hours.
  {
    let clock = 1_765_000_000_000;
    const stores = createMemoryOrchestratorStores({ now: () => clock });
    const service = new WorkspaceService({
      workspaces: stores.workspaces,
      patches: stores.patches,
      now: () => clock,
      config: { leaseTtlMs: 120_000, leaseHeartbeatMs: 30_000 },
    });
    try {
      const { workspace, lease } = await service.create({
        owner: 'user:default/alice',
        holder: 'wf-terminated/1',
      });
      // Enter 12h wait -> bounded 25m wait lease TTL.
      await service.heartbeatLease({
        workspaceId: workspace.id,
        owner: 'user:default/alice',
        leaseId: lease!.leaseId,
        leaseTtlMs: 25 * 60_000,
      });
      // Workflow is force-terminated here: no further ticks and no finally cleanup run.
      clock += 20 * 60_000;
      await assert.rejects(
        service.destroy({ workspaceId: workspace.id, owner: 'user:default/alice' }),
        err => isWorkspaceError(err, 'workspace_busy'),
      );
      // After 25 minutes (not 12 hours!), lease has expired and destroy succeeds without force.
      clock += 5 * 60_000 + 1;
      const destroyed = await service.destroy({ workspaceId: workspace.id, owner: 'user:default/alice' });
      assert.equal(destroyed.status, 'destroyed');
    } finally {
      await stores.close();
    }
  }
});

test('WORKSPACE_SNAPSHOT_MAX_BYTES > MAX_PATCH_BYTES works end-to-end and proxy serves POST /workspaces/:id/heartbeat', async () => {
  let clock = Date.now();
  const stores = createMemoryOrchestratorStores({ patchStore: { maxBytes: 100 }, now: () => clock });
  const service = new WorkspaceService({
    workspaces: stores.workspaces,
    patches: stores.patches,
    now: () => clock,
    config: {
      leaseTtlMs: 120_000,
      leaseHeartbeatMs: 30_000,
      maxSnapshotBytes: 500,
    },
  });
  const aliceRun = await stores.runs.register({
    runId: 'wf-big-snap/1',
    trigger: 'user',
    initiator: 'user:default/alice',
    verified: true,
    upstreams: [],
    maxTokens: 1000,
    ttlMs: 300_000,
  });
  const resolveOwner = async (runId: string) => {
    const run = await stores.runs.find(runId, { includeExpired: true });
    if (!run || !run.verified || !run.initiator) throw new WorkspaceError('workspace_not_found', 'missing owner');
    return run.initiator;
  };
  const proxy = new LlmProxy({
    upstreamBaseUrl: 'http://127.0.0.1:1/v1',
    upstreamKey: 'sk-test',
    model: 'test',
    maxPatchBytes: 100,
    runKeyStore: stores.runKeys,
    savePatch: data => stores.patches.save(data),
    workspaceSnapshots: {
      maxBytes: 500,
      save: async ({ runId, workspaceId, leaseId, data }) => {
        const owner = await resolveOwner(runId);
        await service.verifyLease({ workspaceId, owner, leaseId });
        return service.storeSnapshotBlob(data);
      },
      readLatest: async ({ runId, workspaceId }) => {
        const owner = await resolveOwner(runId);
        const latest = await service.readLatestSnapshot(workspaceId, owner);
        return latest?.archive;
      },
      heartbeat: async ({ runId, workspaceId, leaseId }) => {
        const owner = await resolveOwner(runId);
        return service.keepLeaseAlive({ workspaceId, owner, leaseId });
      },
    },
  });
  const port = await proxy.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    const aliceKey = await proxy.issue(aliceRun.runId, 300_000, 1000);
    const { workspace, lease } = await service.create({ owner: 'user:default/alice', holder: aliceRun.runId });

    // Regular git patch upload of 300 bytes still obeys MAX_PATCH_BYTES=100 (413).
    const patchRes = await fetch(`${base}/patches`, {
      method: 'POST',
      headers: { authorization: `Bearer ${aliceKey}`, 'content-type': 'application/octet-stream' },
      body: Buffer.alloc(300, 0x41),
    });
    assert.equal(patchRes.status, 413);

    // Workspace snapshot upload of 300 bytes (> MAX_PATCH_BYTES=100, <= WORKSPACE_SNAPSHOT_MAX_BYTES=500) succeeds!
    const snapPayload = Buffer.alloc(300, 0x42);
    const uploadRes = await fetch(`${base}/workspaces/${workspace.id}/snapshots`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${aliceKey}`,
        'x-workspace-lease-id': lease!.leaseId,
        'content-type': 'application/gzip',
      },
      body: snapPayload,
    });
    assert.equal(uploadRes.status, 201);
    const ref = (await uploadRes.json()) as { id: string; bytes: number; sha256: string };
    await service.commitSnapshot({
      workspaceId: workspace.id,
      owner: 'user:default/alice',
      leaseId: lease!.leaseId,
      snapshot: { patchRef: ref, kind: 'scratch', compression: 'gzip', createdAt: clock },
    });

    // Reading back the 300-byte snapshot also succeeds (not rejected by MAX_PATCH_BYTES=100).
    const getRes = await fetch(`${base}/workspaces/${workspace.id}/snapshots/latest`, {
      headers: { authorization: `Bearer ${aliceKey}` },
    });
    assert.equal(getRes.status, 200);
    assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), snapPayload);

    // 600-byte snapshot still fails with 413 snapshot_too_large.
    const tooBig = await fetch(`${base}/workspaces/${workspace.id}/snapshots`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${aliceKey}`,
        'x-workspace-lease-id': lease!.leaseId,
        'content-type': 'application/gzip',
      },
      body: Buffer.alloc(600, 0x43),
    });
    assert.equal(tooBig.status, 413);

    // POST /workspaces/:id/heartbeat renews lease expiry; wrong leaseId returns 409 workspace_lease_lost.
    clock += 60_000;
    const hbRes = await fetch(`${base}/workspaces/${workspace.id}/heartbeat`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${aliceKey}`,
        'x-workspace-lease-id': lease!.leaseId,
      },
    });
    assert.equal(hbRes.status, 200);
    const hbBody = (await hbRes.json()) as { expiresAt: number };
    assert.equal(hbBody.expiresAt, clock + 120_000);

    const badHb = await fetch(`${base}/workspaces/${workspace.id}/heartbeat`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${aliceKey}`,
        'x-workspace-lease-id': `lease-${'0'.repeat(32)}`,
      },
    });
    assert.equal(badHb.status, 409);
  } finally {
    await proxy.close();
    await stores.close();
  }
});

test('LlmProxy enforces server-side ?baseCommit= allowlist recorded by sourceFor per run', async () => {
  const stores = createMemoryOrchestratorStores();
  const allowedSha = '1'.repeat(40);
  const forbiddenSha = '2'.repeat(40);
  const bundleCalls: Array<{ repo: string; branch: string; baseCommit?: string }> = [];

  const proxy = new LlmProxy({
    upstreamBaseUrl: 'http://127.0.0.1:1/v1',
    upstreamKey: 'sk-test',
    model: 'test',
    runKeyStore: stores.runKeys,
    bundle: async (repo, branch, baseCommit) => {
      bundleCalls.push({ repo, branch, baseCommit });
      return Buffer.from(`bundle:${repo}:${branch}:${baseCommit ?? 'none'}`);
    },
    authorizeBundleBaseCommit: (runId, repo, branch, baseCommit) =>
      authorizeBundleBaseCommit(stores.runs, runId, repo, branch, baseCommit),
  });
  const failClosedProxy = new LlmProxy({
    upstreamBaseUrl: 'http://127.0.0.1:1/v1',
    upstreamKey: 'sk-test',
    model: 'test',
    runKeyStore: stores.runKeys,
    bundle: async () => Buffer.from('should-not-serve'),
  });
  const port = await proxy.listen(0, '127.0.0.1');
  const fcPort = await failClosedProxy.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const prevAllowed = process.env.GIT_ALLOWED_REPOS;
  process.env.GIT_ALLOWED_REPOS = 'org/app';

  try {
    const activities = orchestratorActivities(
      proxy,
      `${base}/v1`,
      undefined,
      stores.patches,
      undefined,
      {},
      undefined,
      stores.runs,
    );
    const run1Key = await proxy.issue('wf-base/1', 60_000, 100);
    const run2Key = await proxy.issue('wf-base/2', 60_000, 100);

    // Before sourceFor records baseCommit, any ?baseCommit= is rejected with 403.
    const beforeRecord = await fetch(`${base}/bundle/org/app/main?baseCommit=${allowedSha}`, {
      headers: { authorization: `Bearer ${run1Key}` },
    });
    assert.equal(beforeRecord.status, 403);
    assert.equal(bundleCalls.length, 0);

    // sourceFor records allowedSha specifically for (wf-base/1, org/app, main).
    const src = await activities.sourceFor({
      runId: 'wf-base/1',
      repo: 'org/app',
      branch: 'main',
      baseCommit: allowedSha,
    });
    assert.equal(src.bundleUrl, `${base}/bundle/org/app/main?baseCommit=${allowedSha}`);

    // Matching SHA for run1 succeeds.
    const okRes = await fetch(src.bundleUrl!, { headers: { authorization: `Bearer ${run1Key}` } });
    assert.equal(okRes.status, 200);
    assert.equal(await okRes.text(), `bundle:org/app:main:${allowedSha}`);

    // Different SHA (e.g. from another branch) is denied with 403 without invoking bundle().
    const callsBeforeForbidden = bundleCalls.length;
    const forgedRes = await fetch(`${base}/bundle/org/app/main?baseCommit=${forbiddenSha}`, {
      headers: { authorization: `Bearer ${run1Key}` },
    });
    assert.equal(forgedRes.status, 403);
    assert.equal(bundleCalls.length, callsBeforeForbidden);

    // Empty ?baseCommit= is denied with 403.
    const emptyRes = await fetch(`${base}/bundle/org/app/main?baseCommit=`, {
      headers: { authorization: `Bearer ${run1Key}` },
    });
    assert.equal(emptyRes.status, 403);

    // Another run (run2) cannot use run1's authorized baseCommit.
    const crossRunRes = await fetch(`${base}/bundle/org/app/main?baseCommit=${allowedSha}`, {
      headers: { authorization: `Bearer ${run2Key}` },
    });
    assert.equal(crossRunRes.status, 403);

    // Request without ?baseCommit still works normally.
    const plainRes = await fetch(`${base}/bundle/org/app/main`, {
      headers: { authorization: `Bearer ${run1Key}` },
    });
    assert.equal(plainRes.status, 200);
    assert.equal(await plainRes.text(), 'bundle:org/app:main:none');

    // Proxy without authorizeBundleBaseCommit configured fails closed (403) when ?baseCommit is supplied.
    const fcRes = await fetch(`http://127.0.0.1:${fcPort}/bundle/org/app/main?baseCommit=${allowedSha}`, {
      headers: { authorization: `Bearer ${run1Key}` },
    });
    assert.equal(fcRes.status, 403);
  } finally {
    if (prevAllowed === undefined) delete process.env.GIT_ALLOWED_REPOS;
    else process.env.GIT_ALLOWED_REPOS = prevAllowed;
    await proxy.close();
    await failClosedProxy.close();
    await stores.close();
  }
});

test('pushPatch falls back to git apply --3way when base branch moved without conflicting lines and rejects real conflicts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-3way-'));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const prevAllowed = process.env.GIT_ALLOWED_REPOS;
  process.env.GIT_ALLOWED_REPOS = 'org/demo';

  try {
    const bareRemote = join(root, 'remote.git');
    const seed = join(root, 'seed');
    const agentWt = join(root, 'agent');
    const orchDir = join(root, 'orch');
    await mkdir(seed, { recursive: true });
    await run('git', ['init', '--bare', '-q', bareRemote], { env: gitEnv });
    await run('git', ['init', '-q', '-b', 'main'], { cwd: seed, env: gitEnv });
    await writeFile(
      join(seed, 'app.txt'),
      ['line1', 'line2', 'line3', 'line4', 'line5', 'line6', 'line7', 'line8', 'line9', 'line10'].join('\n') + '\n',
    );
    await run('git', ['add', '-A'], { cwd: seed, env: gitEnv });
    await run('git', ['commit', '-q', '-m', 'base commit 1'], { cwd: seed, env: gitEnv });
    await run('git', ['remote', 'add', 'origin', bareRemote], { cwd: seed, env: gitEnv });
    await run('git', ['push', '-q', 'origin', 'main'], { cwd: seed, env: gitEnv });

    // Agent clones commit 1 and modifies line2 (which sits in context of line1 if line1 also changes -> plain apply fails, --3way merges!).
    await run('git', ['clone', '-q', '-b', 'main', bareRemote, agentWt], { env: gitEnv });
    await writeFile(
      join(agentWt, 'app.txt'),
      ['line1', 'line2', 'line3', 'line4', 'line5', 'line6', 'line7', 'line8', 'line9-agent', 'line10'].join('\n') +
        '\n',
    );
    const nonConflictPatch = (await run('git', ['diff', '--binary', '--no-color', 'HEAD'], { cwd: agentWt, env: gitEnv }))
      .stdout;

    // Also build a patch that edits line1 directly (will conflict with upstream's edit to line1).
    await writeFile(
      join(agentWt, 'app.txt'),
      ['line1-agent-conflict', 'line2', 'line3', 'line4', 'line5', 'line6', 'line7', 'line8', 'line9', 'line10'].join(
        '\n',
      ) + '\n',
    );
    const conflictPatch = (await run('git', ['diff', '--binary', '--no-color', 'HEAD'], { cwd: agentWt, env: gitEnv }))
      .stdout;

    // Upstream advances main to commit 2 modifying line1 AND line6 (inside line9's 3-line unified diff context so plain apply fails, while 3-way merges cleanly!).
    await writeFile(
      join(seed, 'app.txt'),
      ['line1-upstream', 'line2', 'line3', 'line4', 'line5', 'line6-upstream', 'line7', 'line8', 'line9', 'line10'].join(
        '\n',
      ) + '\n',
    );
    await run('git', ['add', '-A'], { cwd: seed, env: gitEnv });
    await run('git', ['commit', '-q', '-m', 'upstream commit 2'], { cwd: seed, env: gitEnv });
    await run('git', ['push', '-q', 'origin', 'main'], { cwd: seed, env: gitEnv });

    const localHost: GitHost = {
      name: 'ssh',
      defaultBlockedPaths: [],
      validateRepo: repo => repo === 'org/demo',
      getRemoteCredential: async () => ({ url: bareRemote, cleanUrl: bareRemote, env: {}, redactTokens: [] }),
      branchUrls: (_repo, base, branch) => ({
        branchUrl: `https://example.test/tree/${branch}`,
        compareUrl: `https://example.test/compare/${base}...${branch}`,
      }),
      openChange: async () => ({}),
      findChange: async () => ({}),
    };

    // Non-conflicting patch against commit 1 applies cleanly on commit 2 via --3way!
    const pushed = await pushPatch(
      {
        repo: 'org/demo',
        baseBranch: 'main',
        branch: 'code-agent/three-way-ok',
        patch: nonConflictPatch,
        title: 'apply via 3way',
      },
      { host: localHost, dir: orchDir },
    );
    assert.ok(pushed.sha);
    const verifyWt = join(root, 'verify');
    await run('git', ['clone', '-q', '-b', 'code-agent/three-way-ok', bareRemote, verifyWt], { env: gitEnv });
    const mergedText = await readFile(join(verifyWt, 'app.txt'), 'utf8');
    assert.ok(mergedText.includes('line1-upstream'), 'keeps upstream change');
    assert.ok(mergedText.includes('line6-upstream'), 'keeps upstream context change');
    assert.ok(mergedText.includes('line9-agent'), 'keeps agent change');

    // Genuine same-line conflict in non-revise mode throws non-retryable PatchApplyFailed (no wasted retry).
    await assert.rejects(
      pushPatch(
        {
          repo: 'org/demo',
          baseBranch: 'main',
          branch: 'code-agent/three-way-conflict',
          patch: conflictPatch,
          title: 'conflicting patch',
        },
        { host: localHost, dir: orchDir },
      ),
      err =>
        err instanceof ApplicationFailure &&
        err.nonRetryable === true &&
        err.type === 'PatchApplyFailed' &&
        /patch does not apply/.test(err.message),
    );
  } finally {
    if (prevAllowed === undefined) delete process.env.GIT_ALLOWED_REPOS;
    else process.env.GIT_ALLOWED_REPOS = prevAllowed;
    await rm(root, { recursive: true, force: true });
  }
});



test('a reused workspace keeps its repository and base branch', async () => {
  const stores = createMemoryOrchestratorStores();
  const service = new WorkspaceService({
    workspaces: stores.workspaces,
    patches: stores.patches,
    config: parseWorkspaceConfig({}),
    checkRepoAccess: async () => true,
  });
  const owner = 'user:default/alice';
  const claim = async (workspaceId: string, source: { repo?: string; baseBranch?: string }) => {
    const { lease } = await service.claimLease({ workspaceId, owner, holder: 'next', ...source });
    await service.releaseLease({ workspaceId, owner, leaseId: lease.leaseId });
  };

  const { workspace } = await service.create({ owner, repo: 'org/app', baseBranch: 'main' });
  for (const source of [{ repo: 'org/other', baseBranch: 'main' }, { repo: 'org/app', baseBranch: 'release-1' }]) {
    await assert.rejects(claim(workspace.id, source), err => isWorkspaceError(err, 'workspace_source_mismatch'));
  }
  // The same source, as a revision of the branch passes it, and a claim that names none.
  await claim(workspace.id, { repo: 'org/app', baseBranch: 'main' });
  await claim(workspace.id, {});

  // A child that takes over the lease of its parent is held to the same source.
  const { lease } = await service.claimLease({ workspaceId: workspace.id, owner, holder: 'parent' });
  const held = { workspaceId: workspace.id, owner, leaseId: lease.leaseId };
  await assert.rejects(
    service.verifyLease({ ...held, repo: 'org/other', baseBranch: 'main' }),
    err => isWorkspaceError(err, 'workspace_source_mismatch'),
  );
  await service.verifyLease({ ...held, repo: 'org/app', baseBranch: 'main' });

  const scratch = await service.create({ owner });
  await claim(scratch.workspace.id, { repo: 'org/app', baseBranch: 'main' });
  await stores.close();
});

test('a coder run pushes before the chain-end snapshot, which learns the pushed patch', async () => {
  const sha256 = 'a'.repeat(64);
  const events: string[] = [];
  const stores = createMemoryOrchestratorStores();
  const service = new WorkspaceService({
    workspaces: stores.workspaces,
    patches: stores.patches,
    config: parseWorkspaceConfig({}),
    checkRepoAccess: async () => true,
  });
  for (const patched of [true, false]) {
    events.length = 0;
    const sandbox = new FakeSandboxProvider({
      execResult: { summary: 'edited', artifacts: [], patchRef: { id: 'patch-1', bytes: 12, sha256 } },
      snapshotResult: () => {
        events.push('snapshot');
        throw new Error('the snapshot itself is not under test');
      },
    });
    const result = await runCodeAgentWorkflow(
      [
        {
          role: 'coder',
          repo: 'org/app',
          baseBranch: 'main',
          workspaceKey: 'alice',
          spec: 'fix',
          verifyCommands: ['t'],
          delegation: { requestedBy: 'user:default/alice' },
          workspace: { scratch: false },
        },
      ],
      {
        orchestrator: {
          verifyGrant: async () => ({ verified: true, requestedBy: 'user:default/alice' }),
          issueRunKey: async () => ({ key: 'key', baseUrl: 'http://orchestrator.test/v1' }),
          revokeRunKey: async () => ({ usedTokens: 7 }),
          sourceFor: async () => ({}),
          createWorkspace: async (args: Parameters<WorkspaceService['create']>[0]) => ({
            ...(await service.create(args)),
            snapshotUploadUrl: 'http://orchestrator.test/snapshots',
            leaseHeartbeatMs: 30_000,
            leaseTtlMs: 120_000,
          }),
          commitWorkspaceSnapshot: async () => assert.fail('the snapshot fails'),
          releaseWorkspaceLease: async (args: Parameters<WorkspaceService['releaseLease']>[0]) => service.releaseLease(args),
          proposeRepoMemory: async () => ({}),
          pendingWriteApprovals: async () => ({ pending: [] }),
          clearAddedRepos: async () => {},
        },
        git: {
          pushAndOpenPR: async () => {
            events.push('push');
            return { branchUrl: 'b', compareUrl: 'c', changeUrl: 'p', sha: 'abc', files: ['a'] };
          },
          countAgentRevisions: async () => 0,
        },
        sandboxProvider: sandbox,
        workflowInfo: () => ({ workflowId: 'wf', runId: 'run' }),
        nonCancellable: (fn: () => Promise<unknown>) => fn(),
        runtime: { patched: () => patched, setHandler: () => {}, log: { info: () => {}, warn: () => {} } },
      } as unknown as CodeAgentWorkflowDeps,
    );

    assert.equal(result.usedTokens, 7);
    assert.deepEqual(events, patched ? ['push', 'snapshot'] : ['snapshot', 'push']);
    assert.equal(sandbox.snapshotted[0].input.pushedPatchSha256, patched ? sha256 : undefined);
  }
  await stores.close();
});
