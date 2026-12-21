import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ApplicationFailure, CancelledFailure } from '@temporalio/workflow';
import { runCodeAgentWorkflow, type CodeAgentWorkflowDeps } from '../codeAgent';
import { readInput } from '../input';
import { FakeSandboxProvider } from '../sandbox/fakeProvider';
import type { WaitRuntime } from '../wait';
import { isWorkspaceError, isWorkspaceLostError } from '../workspaceTypes';
import { orchestratorActivities } from './activities';
import { LlmProxy } from './proxy';
import { createMemoryOrchestratorStores } from './store';
import { parseWorkspaceConfig, WorkspaceError, WorkspaceService } from './workspace';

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

test('runCodeAgentWorkflow renews workspace lease continuously during a 5-minute exec activity with 2-minute TTL', async () => {
  let clock = 1_750_000_000_000;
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

  // Controllable timer queue simulating Temporal's `condition(isDone, timeoutMs)` advancing workflow time.
  const pendingTimers: Array<{ resolve: (woke: boolean) => void; isDone: () => boolean; durationMs: number }> = [];
  let heartbeatCount = 0;
  let capturedWorkspaceId = '';

  const runtime: WaitRuntime = {
    patched: () => true,
    upsertSearchAttributes: () => {},
    setHandler: () => {},
    condition: async () => false,
    sleep: async () => {},
    now: () => clock,
    sleepUntil: (isDone, timeoutMs) =>
      new Promise<boolean>(resolve => {
        if (isDone()) {
          resolve(true);
          return;
        }
        pendingTimers.push({ resolve, isDone, durationMs: timeoutMs });
      }),
    log: { info: () => {}, warn: () => {} },
  };

  async function flushMicrotasks() {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  let busyCheckedAt3Min = false;
  const sandbox = new FakeSandboxProvider({
    execResult: async (_handle, input) => {
      assert.ok(input.workspaceLease?.heartbeatUrl, 'sandbox activity receives workspaceLease heartbeat metadata');
      assert.equal(input.workspaceLease?.intervalMs, 30_000);
      // Simulate a 5-minute activity (10 x 30s intervals) while lease TTL is only 2 minutes.
      for (let step = 1; step <= 10; step++) {
        await flushMicrotasks();
        const timer = pendingTimers.shift();
        assert.ok(timer, `expected heartbeat timer at step ${step}`);
        clock += timer.durationMs;
        timer.resolve(false);
        await flushMicrotasks();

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
      return { summary: 'finished 5-min run', artifacts: [], sessionId: 'ses_long_1' };
    },
  });

  // Resolve any trailing sleepUntil timer once exec/create/snapshot sets `settled = true`.
  const origSnapshot = sandbox.snapshot.bind(sandbox);
  sandbox.snapshot = async (handle, input) => {
    while (pendingTimers.length > 0) {
      const t = pendingTimers.shift()!;
      t.resolve(t.isDone());
    }
    const res = await origSnapshot(handle, input);
    while (pendingTimers.length > 0) {
      const t = pendingTimers.shift()!;
      t.resolve(t.isDone());
    }
    return res;
  };
  const origCreate = sandbox.create.bind(sandbox);
  sandbox.create = async input => {
    const h = await origCreate(input);
    while (pendingTimers.length > 0) {
      const t = pendingTimers.shift()!;
      t.resolve(t.isDone());
    }
    return h;
  };

  const resultPromise = runCodeAgentWorkflow(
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
        issueRunKey: async () => ({ key: 'rk-long', baseUrl: 'http://orchestrator:8080/v1' }),
        sourceFor: async () => ({}),
        revokeRunKey: async () => ({ usedTokens: 42 }),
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
          heartbeatCount += 1;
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
      runtime,
    },
  );

  // Wake any pending sleepUntil after exec completes its finally block.
  const wakeLoop = setInterval(() => {
    for (let i = pendingTimers.length - 1; i >= 0; i--) {
      if (pendingTimers[i].isDone()) {
        pendingTimers.splice(i, 1)[0].resolve(true);
      }
    }
  }, 5);
  try {
    const result = await resultPromise;
    assert.equal(result.summary, 'finished 5-min run');
    assert.equal(busyCheckedAt3Min, true);
    assert.ok(heartbeatCount >= 10, `expected >= 10 lease heartbeats during 5-min run, got ${heartbeatCount}`);
    assert.equal(sandbox.snapshotted.length, 1, 'snapshot succeeded without workspace_lease_lost');
    const finalWs = await service.inspect(capturedWorkspaceId, 'user:default/alice');
    assert.equal(finalWs.lease, null);
    assert.equal(finalWs.latestSnapshot?.opencodeSessionId, 'ses_long_1');
  } finally {
    clearInterval(wakeLoop);
    await stores.close();
  }
});

test('runCodeAgentWorkflow renews workspace lease during human wait and captures snapshots on wait timeout, stop, cancel, reauth stop, and write-approval stop', async () => {
  type WaitExitScenario =
    | 'human-timeout'
    | 'human-stop'
    | 'human-cancel'
    | 'reauth-stop'
    | 'write-approval-stop';

  async function runScenario(scenario: WaitExitScenario) {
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
    let waitHeartbeats = 0;
    let busyDuringWaitChecked = false;
    const issuedTokenCaps: number[] = [];
    let keyCounter = 0;
    let revokedCount = 0;
    let waitSlices = 0;

    const runtime: WaitRuntime = {
      patched: () => true,
      upsertSearchAttributes: () => {},
      setHandler: (def, handler) => {
        handlers.set(def.name, handler);
      },
      now: () => clock,
      sleep: async () => {},
      condition: async (isDone, timeoutMs = 30_000) => {
        if (scenario === 'human-cancel') {
          throw new CancelledFailure('workflow cancelled during human wait');
        }
        waitSlices += 1;
        clock += timeoutMs;
        // On human-timeout, step through 6 x 30s = 3 minutes (past 2-min TTL) before timing out at 300s.
        if (scenario === 'human-timeout') {
          if (waitSlices === 6) {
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
        // For stop scenarios, advance 60s then invoke stopRun update.
        const stop = handlers.get('stopRun');
        assert.ok(stop, 'stopRun handler must be registered');
        stop({ reason: 'user stopped while waiting', stoppedBy: 'user:default/alice' });
        return isDone();
      },
      log: { info: () => {}, warn: () => {} },
    };

    const sandbox = new FakeSandboxProvider({
      execResult: {
        summary: 'paused for input',
        artifacts: [],
        sessionId: `ses_${scenario}`,
        ...(scenario.startsWith('human-') ? { question: 'which port?' } : {}),
      },
    });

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
            askHumanTimeoutSeconds: 300,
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
              // Simulate pre-wait usage of 250 tokens; final revoke on zero-token upload key returns 0 without runStore.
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
            pendingWriteApprovals: async () =>
              scenario === 'write-approval-stop'
                ? {
                    pending: [
                      {
                        id: 'wa-1',
                        upstream: 'jira',
                        tool: 'create_issue',
                        arguments: { title: 'x' },
                        requestedAt: '2026-12-21T00:00:00Z',
                        status: 'pending',
                      },
                    ],
                  }
                : { pending: [] },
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
              waitHeartbeats += 1;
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

      // Every wait exit MUST issue a zero-token key, capture & commit a snapshot, and release the lease.
      assert.equal(sandbox.snapshotted.length, 1, `${scenario}: must capture snapshot on wait exit`);
      assert.equal(issuedTokenCaps[issuedTokenCaps.length - 1], 0, `${scenario}: temporary upload key must have maxTokens=0`);
      const ws = await service.inspect(capturedWorkspaceId, 'user:default/alice');
      assert.equal(ws.lease, null, `${scenario}: lease must be released`);
      assert.ok(ws.latestSnapshot, `${scenario}: snapshot must be committed`);
      if (scenario === 'human-timeout') {
        assert.equal(busyDuringWaitChecked, true, 'lease stayed active past 2-min TTL during human wait');
        assert.ok(waitHeartbeats >= 9, `expected repeated lease heartbeats during 5-min wait, got ${waitHeartbeats}`);
      }
    } finally {
      await stores.close();
    }
  }

  await runScenario('human-timeout');
  await runScenario('human-stop');
  await runScenario('human-cancel');
  await runScenario('reauth-stop');
  await runScenario('write-approval-stop');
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
        return service.heartbeatLease({ workspaceId, owner, leaseId });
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

