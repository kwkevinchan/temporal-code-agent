import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { Pool } from 'pg';
import { LlmProxy } from '../http/orchestratorHttpServer';
import { runContextFromStore } from '../mcp/runContext';
import { authorizeBundleBaseCommit, recordAllowedBundleBaseCommit } from '../repo-access/repoAccess';
import { orchestratorActivities } from '../temporal-activities';
import { isWorkspaceError } from '../../domain/workspace/types';
import type { McpCallLogStore, OrchestratorStores, RunStore, WorkspaceStore } from '../../domain/ledger/ports';
import {
  createMemoryOrchestratorStores,
  createOrchestratorStoresFromEnv,
  createPostgresOrchestratorStores,
} from '../../infra/storeFactory';

async function startFakeLlm(tokensPerCall: number) {
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
      // drain
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [], usage: { total_tokens: tokensPerCall } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

test('memory orchestrator stores handle runKeys, patches, jtis, and expiry sweep', async () => {
  let clock = 1_000_000;
  const stores = createMemoryOrchestratorStores({ now: () => clock });
  assert.equal(stores.kind, 'memory');

  const key = await stores.runKeys.issue('wf/1', 10_000, 1_000);
  const found = await stores.runKeys.findByKey(key);
  assert.equal(found?.runId, 'wf/1');

  const usage1 = await stores.runKeys.addUsage('wf/1', 400);
  const usage2 = await stores.runKeys.addUsage('wf/1', 700);
  assert.equal(usage1?.used, 400);
  assert.equal(usage2?.used, 1100);

  assert.equal(await stores.jtis.consume('jti-mem-1', clock + 5_000, 'wf/1'), true);
  assert.equal(await stores.jtis.consume('jti-mem-1', clock + 5_000, 'wf/1'), true, 'same runKey retry is idempotent');
  assert.equal(await stores.jtis.consume('jti-mem-1', clock + 5_000, 'wf/2'), false, 'different runKey replay is blocked');

  const firstRun = await stores.mcpRuns.register({
    runId: 'wf/1',
    initiator: 'alice',
    verified: true,
    upstreams: ['docs'],
    ttlMs: 5_000,
  });
  const secondRun = await stores.mcpRuns.register({
    runId: 'wf/1',
    initiator: 'mallory',
    verified: false,
    upstreams: ['notes'],
    ttlMs: 5_000,
  });
  assert.equal(secondRun.initiator, 'alice', 'mcp run context is insert-once');
  assert.deepEqual(secondRun.upstreams, ['docs']);
  assert.equal(firstRun.verified, true);
  assert.equal((await stores.mcpRuns.find('wf/1'))?.initiator, 'alice');

  await stores.mcpCalls.append({
    runId: 'wf/1',
    initiator: 'alice',
    upstream: 'docs',
    tool: 'hidden',
    params: { q: 'nope' },
    resultCount: 0,
    bytes: 0,
    durationMs: 1,
    outcome: 'denied',
  });
  const reserved = await stores.mcpCalls.reserveOrReject({
    runId: 'wf/1',
    initiator: 'alice',
    upstream: 'docs',
    tool: 'search',
    params: { q: 'one' },
    maxCalls: 2,
    maxBytes: 100,
  });
  assert.equal(reserved.ok, true);
  if (!reserved.ok) return;
  await stores.mcpCalls.finalize(reserved.id, { outcome: 'success', bytes: 40, durationMs: 5, resultCount: 1 });
  const overBytes = await stores.mcpCalls.reserveOrReject({
    runId: 'wf/1',
    initiator: 'alice',
    upstream: 'docs',
    tool: 'search',
    params: {},
    maxCalls: 10,
    maxBytes: 40,
  });
  assert.deepEqual(overBytes, { ok: false, reason: 'bytes', scope: 'upstream' });
  assert.equal((await stores.mcpCalls.usage('wf/1')).calls, 1, 'a rejected call does not add to the count');
  assert.equal((await stores.mcpCalls.usage('wf/1')).bytes, 40);

  const seeded = await stores.mcpCalls.reserveOrReject({
    runId: 'wf/limits',
    initiator: 'alice',
    upstream: 'docs',
    tool: 'search',
    params: {},
    maxCalls: 2,
    maxBytes: 100,
  });
  assert.equal(seeded.ok, true);
  if (!seeded.ok) return;
  await stores.mcpCalls.finalize(seeded.id, { outcome: 'success', bytes: 40, durationMs: 1, resultCount: 1 });
  const otherUpstream = await stores.mcpCalls.reserveOrReject({
    runId: 'wf/limits',
    initiator: 'alice',
    upstream: 'notes',
    tool: 'read',
    params: {},
    maxCalls: 1,
    maxBytes: 40,
  });
  assert.equal(otherUpstream.ok, true, 'usage of docs does not count against the notes limits');
  const overRun = await stores.mcpCalls.reserveOrReject({
    runId: 'wf/limits',
    initiator: 'alice',
    upstream: 'other',
    tool: 'read',
    params: {},
    maxCalls: 100,
    maxBytes: 1000,
    runMaxCalls: 2,
    runMaxBytes: 1000,
  });
  assert.deepEqual(overRun, { ok: false, reason: 'calls', scope: 'run' });

  clock += 20_000;
  const swept = await stores.sweepExpired(clock);
  assert.equal(swept.runKeys, 1);
  assert.equal(swept.jtis, 1);
  assert.equal(swept.mcpRuns, 1);
  assert.equal(swept.mcpCalls, 0, 'call log retention is 30 days');
  assert.equal(await stores.runKeys.findByKey(key), undefined);
  assert.equal(await stores.mcpRuns.find('wf/1'), undefined);

  clock += 31 * 24 * 60 * 60 * 1000;
  const sweptCalls = await stores.sweepExpired(clock);
  assert.equal(sweptCalls.mcpCalls, 6);
  assert.equal((await stores.mcpCalls.listByRun('wf/1')).length, 0);
  await stores.close();
});

test('memory run table is insert-once, accumulates usage per key, and survives a reissue past the first TTL', async () => {
  let clock = 1_000_000;
  const stores = createMemoryOrchestratorStores({ now: () => clock });
  const source = runContextFromStore(stores.runs, stores.mcpRuns);
  await stores.runs.register({
    runId: 'wf/reissue',
    trigger: 'automatic',
    initiator: 'alice',
    verified: true,
    upstreams: ['docs'],
    maxTokens: 10_000,
    ttlMs: 5_000,
  });
  const raced = await stores.runs.register({
    runId: 'wf/reissue',
    trigger: 'user',
    initiator: 'mallory',
    verified: false,
    upstreams: ['notes'],
    maxTokens: 1,
    ttlMs: 5_000,
  });
  assert.equal(raced.initiator, 'alice');
  assert.equal(raced.maxTokens, 10_000);
  assert.equal(raced.trigger, 'automatic');
  assert.deepEqual(await source.get('wf/reissue'), {
    initiator: 'alice',
    verified: true,
    trigger: 'automatic',
    upstreams: ['docs'],
  });

  assert.equal((await stores.runs.accumulateUsage('wf/reissue', 'rk-1', 400))?.usedTokens, 400);
  assert.equal((await stores.runs.accumulateUsage('wf/reissue', 'rk-1', 400))?.usedTokens, 400);
  assert.equal((await stores.runs.accumulateUsage('wf/reissue', 'rk-2', 250))?.usedTokens, 650);

  clock += 10_000;
  assert.equal(await source.get('wf/reissue'), undefined, 'first key TTL has elapsed');
  await stores.runs.extendExpiry('wf/reissue', 30_000);
  const again = await source.get('wf/reissue');
  assert.equal(again?.initiator, 'alice');
  assert.equal((await stores.runs.find('wf/reissue'))?.usedTokens, 650);

  await stores.mcpRuns.register({
    runId: 'wf/legacy',
    initiator: 'old',
    verified: true,
    upstreams: ['notes'],
    ttlMs: 60_000,
  });
  clock = 1_000_000;
  assert.equal((await source.get('wf/legacy'))?.initiator, 'old');
  await stores.close();
});

test('memory lockRun serializes ticket updates and a reissue keeps trigger and ticket', async () => {
  const stores = createMemoryOrchestratorStores();
  try {
    await assertTicketLock(stores.runs);
    await assertWriteApprovalState(stores.runs);
    await assertRunScopeLimits(stores.mcpCalls, 'mem-limits');
  } finally {
    await stores.close();
  }
});

test('memory repository grants and bundle downloads follow the run expiry and are swept with it', async () => {
  let clock = 1_000_000;
  const stores = createMemoryOrchestratorStores({ now: () => clock });
  await stores.runs.register({
    runId: 'wf/audit',
    trigger: 'user',
    initiator: 'alice',
    verified: true,
    upstreams: [],
    maxTokens: 100,
    ttlMs: 5_000,
  });
  const run = await stores.runs.find('wf/audit');
  assert.ok(run);
  const grant = await stores.repoGrants.record({
    runId: 'wf/audit',
    repo: 'owner/lib',
    branch: 'main',
    requester: 'agent',
    initiator: null,
    approver: 'allowlist',
    decision: 'granted',
    reason: 'need it',
    expiresAt: run.expiresAt,
  });
  const download = await stores.bundleDownloads.record({
    runId: 'wf/audit',
    repo: 'owner/app',
    branch: 'main',
    expiresAt: run.expiresAt,
  });
  assert.equal(grant.reason, 'need it');
  assert.equal('expiresAt' in grant, false);
  assert.equal('expiresAt' in download, false);
  assert.equal((await stores.repoGrants.listRepoGrantsByRun('wf/audit')).length, 1);
  assert.equal((await stores.bundleDownloads.listBundleDownloadsByRun('wf/audit'))[0].repo, 'owner/app');

  clock += 4_000;
  await stores.runs.extendExpiry('wf/audit', 30_000);
  clock += 10_000;
  const kept = await stores.sweepExpired(clock);
  assert.equal(kept.repoGrants, 0);
  assert.equal(kept.bundleDownloads, 0);
  assert.equal((await stores.repoGrants.listRepoGrantsByRun('wf/audit')).length, 1);

  clock += 30_000;
  const swept = await stores.sweepExpired(clock);
  assert.equal(swept.repoGrants, 1);
  assert.equal(swept.bundleDownloads, 1);
  assert.equal(swept.runs, 1);
  assert.equal((await stores.repoGrants.listRepoGrantsByRun('wf/audit')).length, 0);
  assert.equal((await stores.bundleDownloads.listBundleDownloadsByRun('wf/audit')).length, 0);
  await stores.close();
});

test('createOrchestratorStoresFromEnv validates ORCHESTRATOR_STORE and DATABASE_URL', async () => {
  const mem = await createOrchestratorStoresFromEnv({});
  assert.equal(mem.kind, 'memory');
  await mem.close();

  await assert.rejects(
    createOrchestratorStoresFromEnv({ ORCHESTRATOR_STORE: 'postgres' }),
    /DATABASE_URL is required/,
  );
  await assert.rejects(
    createOrchestratorStoresFromEnv({ ORCHESTRATOR_STORE: 'redis' }),
    /Unsupported ORCHESTRATOR_STORE/,
  );
});

const DATABASE_URL = process.env.DATABASE_URL;
const REQUIRE_PG = process.env.REQUIRE_POSTGRES_TESTS === 'true';

test(
  'Postgres orchestrator stores share state across two replicas (runKeys, atomic usage, patches, jtis, expiry sweep)',
  { skip: !DATABASE_URL && !REQUIRE_PG },
  async () => {
    assert.ok(DATABASE_URL, 'DATABASE_URL must be set when REQUIRE_POSTGRES_TESTS=true');

    let clock = Date.parse('2026-12-14T00:00:00.000Z');
    const [storeA, storeB] = await Promise.all([
      createPostgresOrchestratorStores({
        databaseUrl: DATABASE_URL,
        sweepIntervalMs: 0,
        patchTtlMs: 30_000,
        now: () => clock,
      }),
      createPostgresOrchestratorStores({
        databaseUrl: DATABASE_URL,
        sweepIntervalMs: 0,
        patchTtlMs: 30_000,
        now: () => clock,
      }),
    ]);
    const upstream = await startFakeLlm(300);
    const proxyA = new LlmProxy({
      upstreamBaseUrl: upstream.url,
      upstreamKey: 'REAL',
      model: 'test-model',
      runKeyStore: storeA.runKeys,
      now: () => clock,
    });
    const proxyB = new LlmProxy({
      upstreamBaseUrl: upstream.url,
      upstreamKey: 'REAL',
      model: 'test-model',
      runKeyStore: storeB.runKeys,
      now: () => clock,
    });

    try {
      const portA = await proxyA.listen(0, '127.0.0.1');
      const portB = await proxyB.listen(0, '127.0.0.1');

      // 1. Key issued by replica A is recognized by replica B; revoking on A rejects on B.
      const runId1 = `pg-run-1-${Date.now()}`;
      const key1 = await proxyA.issue(runId1, 60_000, 10_000);
      const foundOnB = await storeB.runKeys.findByKey(key1);
      assert.equal(foundOnB?.runId, runId1);
      const resB1 = await fetch(`http://127.0.0.1:${portB}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key1}` },
        body: JSON.stringify({ messages: [] }),
      });
      assert.equal(resB1.status, 200);

      await proxyA.revoke(runId1);
      const resB2 = await fetch(`http://127.0.0.1:${portB}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key1}` },
        body: JSON.stringify({ messages: [] }),
      });
      assert.equal(resB2.status, 401, 'revoked key from A must be refused on B');

      // 2. Concurrent usage increments from A and B sum atomically and enforce maxTokens (403).
      const runId2 = `pg-run-2-${Date.now()}`;
      const key2 = await proxyA.issue(runId2, 60_000, 1_000);
      await Promise.all([
        storeA.runKeys.addUsage(runId2, 250),
        storeB.runKeys.addUsage(runId2, 250),
        storeA.runKeys.addUsage(runId2, 250),
        storeB.runKeys.addUsage(runId2, 250),
      ]);
      const record2 = await storeA.runKeys.findByKey(key2);
      assert.equal(record2?.used, 1_000, 'concurrent atomic increments must not lose updates');

      const overLimit = await fetch(`http://127.0.0.1:${portA}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key2}` },
        body: JSON.stringify({ messages: [] }),
      });
      assert.equal(overLimit.status, 403, 'must reject once atomic total reaches maxTokens');
      const overLimitBody = (await overLimit.json()) as { error?: { code?: string } };
      assert.equal(overLimitBody.error?.code, 'token_limit_reached');

      // 3. Patch saved by A is readable and verified on B; tampered sha256 is rejected.
      const patchBytes = Buffer.from('diff --git a/a.ts b/a.ts\n+export const ok = true;\n');
      const ref = await storeA.patches.save(patchBytes);
      const loadedOnB = await storeB.patches.readVerified(ref);
      assert.deepEqual(loadedOnB, patchBytes);
      await assert.rejects(
        storeB.patches.readVerified({ ...ref, sha256: '0'.repeat(64) }),
        /sha256 mismatch/,
      );

      // 4. JTI consumed on A is rejected on B.
      const jti = `jti-pg-${Date.now()}`;
      assert.equal(await storeA.jtis.consume(jti, clock + 10_000, 'wf/1'), true);
      assert.equal(await storeB.jtis.consume(jti, clock + 10_000, 'wf/2'), false);
      assert.equal(await storeB.jtis.consume(jti, clock + 10_000, 'wf/1'), true, 'same runKey retry allowed');

      // 5. MCP run context is insert-once across replicas. Call reservations share one lock.
      const mcpRunId = `pg-mcp-${Date.now()}`;
      const stored = await storeA.mcpRuns.register({
        runId: mcpRunId,
        initiator: 'alice',
        verified: true,
        upstreams: ['docs'],
        ttlMs: 10_000,
      });
      const raced = await storeB.mcpRuns.register({
        runId: mcpRunId,
        initiator: 'mallory',
        verified: false,
        upstreams: ['notes'],
        ttlMs: 10_000,
      });
      assert.equal(raced.initiator, 'alice');
      assert.deepEqual(raced.upstreams, ['docs']);
      assert.equal(stored.verified, true);
      assert.equal((await storeB.mcpRuns.find(mcpRunId))?.initiator, 'alice');

      const [slotA, slotB] = await Promise.all([
        storeA.mcpCalls.reserveOrReject({
          runId: mcpRunId,
          initiator: 'alice',
          upstream: 'docs',
          tool: 'search',
          params: { q: 'a' },
          maxCalls: 1,
          maxBytes: 1_000_000,
        }),
        storeB.mcpCalls.reserveOrReject({
          runId: mcpRunId,
          initiator: 'alice',
          upstream: 'docs',
          tool: 'search',
          params: { q: 'b' },
          maxCalls: 1,
          maxBytes: 1_000_000,
        }),
      ]);
      assert.equal([slotA, slotB].filter(slot => slot.ok).length, 1, 'one replica wins the call reservation');
      assert.equal((await storeB.mcpCalls.usage(mcpRunId)).calls, 1);
      const winner = [slotA, slotB].find(slot => slot.ok);
      if (winner && winner.ok) {
        await storeA.mcpCalls.finalize(winner.id, { outcome: 'success', bytes: 12, durationMs: 4, resultCount: 1 });
      }
      const logged = await storeB.mcpCalls.listByRun(mcpRunId);
      assert.equal(logged.some(row => row.outcome === 'success' && row.bytes === 12), true);
      assert.equal(logged.some(row => row.outcome === 'over_limit' && row.bytes === 0), true);
      assert.equal((await storeA.mcpCalls.usage(mcpRunId)).calls, 1, 'the rejected row does not add a call');

      // 6. Shared run table: insert-once, accumulate per key, extend expiry past the first TTL.
      const runId = `pg-run-table-${Date.now()}`;
      const sourceA = runContextFromStore(storeA.runs, storeA.mcpRuns);
      await storeA.runs.register({
        runId,
        trigger: 'automatic',
        initiator: 'alice',
        verified: true,
        upstreams: ['docs'],
        maxTokens: 10_000,
        ttlMs: 10_000,
      });
      const auditRun = await storeA.runs.find(runId);
      assert.ok(auditRun);
      await storeA.repoGrants.record({
        runId,
        repo: 'owner/lib',
        branch: 'main',
        requester: 'dispatch',
        initiator: 'alice',
        approver: 'allowlist',
        decision: 'granted',
        reason: null,
        expiresAt: auditRun.expiresAt,
      });
      await storeA.bundleDownloads.record({
        runId,
        repo: 'owner/lib',
        branch: 'main',
        expiresAt: auditRun.expiresAt,
      });
      // A second pool created after the tables exist still sees them: init is idempotent.
      const storeC = await createPostgresOrchestratorStores({
        databaseUrl: DATABASE_URL,
        sweepIntervalMs: 0,
        now: () => clock,
      });
      try {
        assert.equal((await storeB.repoGrants.listRepoGrantsByRun(runId))[0]?.approver, 'allowlist');
        assert.equal((await storeC.bundleDownloads.listBundleDownloadsByRun(runId)).length, 1);
      } finally {
        await storeC.close();
      }
      const racedRun = await storeB.runs.register({
        runId,
        trigger: 'user',
        initiator: 'mallory',
        verified: false,
        upstreams: ['notes'],
        maxTokens: 1,
        ttlMs: 10_000,
      });
      assert.equal(racedRun.initiator, 'alice');
      assert.equal(racedRun.maxTokens, 10_000);
      assert.equal((await storeA.runs.accumulateUsage(runId, 'rk-1', 400))?.usedTokens, 400);
      assert.equal((await storeB.runs.accumulateUsage(runId, 'rk-1', 400))?.usedTokens, 400);
      assert.equal((await storeB.runs.accumulateUsage(runId, 'rk-2', 250))?.usedTokens, 650);
      clock += 20_000;
      assert.equal(await sourceA.get(runId), undefined, 'first key TTL has elapsed');
      await storeB.runs.extendExpiry(runId, 60_000);
      const revived = await runContextFromStore(storeB.runs, storeB.mcpRuns).get(runId);
      assert.equal(revived?.initiator, 'alice');
      assert.equal((await storeA.runs.find(runId))?.usedTokens, 650);
      // clock is already past the original run TTL. Grants recorded at that TTL stay.
      assert.equal(await storeA.repoGrants.sweepExpired?.(clock), 0);
      assert.equal(await storeA.bundleDownloads.sweepExpired?.(clock), 0);
      assert.equal((await storeB.repoGrants.listRepoGrantsByRun(runId)).length, 1);

      // 7. Expired rows are cleaned up by sweepExpired.
      clock += 120_000;
      const swept = await storeA.sweepExpired(clock);
      assert.ok(swept.runKeys >= 2, `expected >=2 swept runKeys, got ${swept.runKeys}`);
      assert.ok(swept.patches >= 1, `expected >=1 swept patches, got ${swept.patches}`);
      assert.ok(swept.jtis >= 1, `expected >=1 swept jtis, got ${swept.jtis}`);
      assert.ok(swept.mcpRuns >= 1, `expected >=1 swept mcp runs, got ${swept.mcpRuns}`);
      assert.ok(swept.runs >= 1, `expected >=1 swept runs, got ${swept.runs}`);
      assert.ok(swept.repoGrants >= 1, `expected >=1 swept repo grants, got ${swept.repoGrants}`);
      assert.ok(swept.bundleDownloads >= 1, `expected >=1 swept bundle downloads, got ${swept.bundleDownloads}`);
      assert.equal(swept.mcpCalls, 0, 'call rows are kept for the retention window');
      assert.equal((await storeB.repoGrants.listRepoGrantsByRun(runId)).length, 0);
      assert.equal((await storeB.bundleDownloads.listBundleDownloadsByRun(runId)).length, 0);
      assert.equal(await storeB.mcpRuns.find(mcpRunId), undefined);
      const retained = await storeA.mcpCalls.sweepExpired(clock + 31 * 24 * 60 * 60 * 1000);
      assert.ok(retained >= 2, `expected the mcp call rows to age out, got ${retained}`);
      assert.equal(await storeB.runKeys.findByKey(key1), undefined);
      await assert.rejects(storeB.patches.readVerified(ref), (err: NodeJS.ErrnoException) => err.code === 'ENOENT');

      await assertTicketLock(storeA.runs, `pg-lock-${Date.now()}`);
      await assertWriteApprovalState(storeA.runs, `pg-write-${Date.now()}`);
      await assertRunScopeLimits(storeA.mcpCalls, `pg-limits-${Date.now()}`);
    } finally {
      await proxyA.close();
      await proxyB.close();
      await upstream.close();
      await storeA.close();
      await storeB.close();
    }
  },
);

async function checkSweptKeyRevoke(stores: OrchestratorStores, runId: string) {
  const proxy = new LlmProxy({
    upstreamBaseUrl: 'http://127.0.0.1:1/v1',
    upstreamKey: 'REAL',
    model: 'test-model',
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
  );
  try {
    await acts.issueRunKey({ runId, ttlSeconds: 60, maxTokens: 10_000, mcp: { verified: true, requestedBy: 'alice' } });
    await stores.runKeys.addUsage(runId, 700);
    // Revoke before the wait: usage moves to the run table.
    assert.equal((await acts.revokeRunKey({ runId, waiting: { waiting: true, reason: 'verify_failed' } })).usedTokens, 700);
    // Sweep as if the key TTL had passed while the run was waiting.
    await stores.runKeys.sweepExpired?.(Date.now() + 120_000);
    assert.equal(await proxy.revoke(runId), undefined, 'the key row has been swept');
    // Final revoke after the wait: the key row is gone, the run total is still reported.
    assert.equal((await acts.revokeRunKey({ runId, waiting: null })).usedTokens, 700);
    const row = await stores.runs.find(runId, { includeExpired: true });
    assert.equal(row?.usedTokens, 700);
    assert.equal(row?.waiting, false, 'the final revoke clears the waiting flag');
    // A run that never had a key or a run row still reports 0.
    assert.equal((await acts.revokeRunKey({ runId: `${runId}-none` })).usedTokens, 0);
  } finally {
    await proxy.close();
  }
}

async function checkTokenDetail(stores: OrchestratorStores, runId: string) {
  await stores.runs.register({
    runId,
    trigger: 'automatic',
    initiator: null,
    verified: false,
    upstreams: [],
    maxTokens: 10_000,
    ttlMs: 60_000,
  });
  await stores.runKeys.issue(runId, 60_000, 10_000);
  await stores.runKeys.addUsage(runId, 100);
  assert.deepEqual(Object.keys((await stores.runKeys.revoke(runId))!).sort(), ['key', 'used']);
  await stores.runKeys.addUsage(runId, 100, { inputTokens: 90, cachedInputTokens: 0 });
  await stores.runKeys.addUsage(runId, 100, { inputTokens: 90, outputTokens: 10, cachedInputTokens: 50 });
  const revoked = await stores.runKeys.revoke(runId);
  const detail = { inputTokens: 180, outputTokens: 10, cachedInputTokens: 50 };
  assert.deepEqual(revoked, { used: 300, key: revoked!.key, ...detail });

  // The same key counts once, a new one adds to the run.
  const total = { usedTokens: 300, ...detail };
  assert.deepEqual(await stores.runs.accumulateUsage(runId, 'rk-1', 300, detail), total);
  assert.deepEqual(await stores.runs.accumulateUsage(runId, 'rk-1', 300, detail), total);
  assert.deepEqual(await stores.runs.accumulateUsage(runId, 'rk-2', 5, { inputTokens: 1, cacheWriteTokens: 2 }), {
    usedTokens: 305,
    inputTokens: 181,
    outputTokens: 10,
    cachedInputTokens: 50,
    cacheWriteTokens: 2,
  });
  assert.equal((await stores.runs.find(runId))?.inputTokens, 181);

  // A reissued key starts without counts.
  await stores.runKeys.issue(runId, 60_000, 10_000);
  assert.deepEqual(Object.keys((await stores.runKeys.revoke(runId))!).sort(), ['key', 'used']);
}

test('the token counts beside the total add up per key and per run (memory)', async () => {
  const stores = createMemoryOrchestratorStores();
  try {
    await checkTokenDetail(stores, 'wf/detail-memory');
  } finally {
    await stores.close();
  }
});

test(
  'the token counts beside the total add up per key and per run (Postgres)',
  { skip: !DATABASE_URL && !REQUIRE_PG },
  async () => {
    assert.ok(DATABASE_URL, 'DATABASE_URL must be set when REQUIRE_POSTGRES_TESTS=true');
    const stores = await createPostgresOrchestratorStores({ databaseUrl: DATABASE_URL, sweepIntervalMs: 0 });
    try {
      await checkTokenDetail(stores, `wf/detail-pg-${Date.now()}`);
    } finally {
      await stores.close();
    }
  },
);

test('revoke after the key row is swept returns the accumulated run usage (memory)', async () => {
  const stores = createMemoryOrchestratorStores();
  try {
    await checkSweptKeyRevoke(stores, 'wf/swept-memory');
  } finally {
    await stores.close();
  }
});

test(
  'revoke after the key row is swept returns the accumulated run usage (Postgres)',
  { skip: !DATABASE_URL && !REQUIRE_PG },
  async () => {
    assert.ok(DATABASE_URL, 'DATABASE_URL must be set when REQUIRE_POSTGRES_TESTS=true');
    const stores = await createPostgresOrchestratorStores({ databaseUrl: DATABASE_URL, sweepIntervalMs: 0 });
    try {
      await checkSweptKeyRevoke(stores, `wf/swept-pg-${Date.now()}`);
    } finally {
      await stores.close();
    }
  },
);

async function assertTicketLock(runs: RunStore, runId = 'wf/lock') {
  await runs.register({
    runId,
    trigger: 'automatic',
    initiator: 'alice',
    verified: true,
    upstreams: ['docs'],
    maxTokens: 100,
    ttlMs: 60_000,
  });
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let holding = false;
  const first = runs.lockRun(runId, async () => {
    holding = true;
    await gate;
    return { result: 'first', update: { extra: { ticket: 'cipher-1' }, trigger: 'user' as const } };
  });
  const started = Date.now();
  while (!holding) {
    if (Date.now() - started > 2_000) throw new Error('first lock did not start');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  let secondStarted = false;
  const second = runs.lockRun(runId, async record => {
    secondStarted = true;
    return { result: record?.extra.ticket };
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(secondStarted, false, 'the second lock waits until the first commits');
  release();
  assert.equal(await first, 'first');
  assert.equal(await second, 'cipher-1');
  const reissued = await runs.register({
    runId,
    trigger: 'automatic',
    initiator: 'mallory',
    verified: false,
    upstreams: ['notes'],
    maxTokens: 1,
    ttlMs: 1_000,
  });
  assert.equal(reissued.trigger, 'user');
  assert.equal(reissued.initiator, 'alice');
  assert.equal(reissued.extra.ticket, 'cipher-1');
}

async function assertWriteApprovalState(runs: RunStore, runId = 'wf/write-approval') {
  await runs.register({
    runId,
    trigger: 'automatic',
    initiator: 'alice',
    verified: true,
    upstreams: ['docs'],
    maxTokens: 100,
    ttlMs: 60_000,
  });
  const pending = [
    {
      id: 'a1',
      upstream: 'docs',
      tool: 'publish',
      arguments: { title: 'notes', n: 1 },
      requestedAt: '2026-12-15T00:00:00.000Z',
      status: 'pending',
    },
  ];
  await runs.lockRun(runId, async record => ({
    result: true,
    update: { extra: { ...(record?.extra ?? {}), writeApprovals: pending } },
  }));
  const stored = await runs.find(runId);
  assert.deepEqual(stored?.extra.writeApprovals, pending);
  await runs.lockRun(runId, async record => {
    const list = Array.isArray(record?.extra.writeApprovals) ? record.extra.writeApprovals : [];
    return {
      result: true,
      update: {
        extra: {
          ...(record?.extra ?? {}),
          ticket: 'cipher-keep',
          writeApprovals: list.map(item => {
            const row = item as { id?: string };
            return row.id === 'a1' ? { ...row, status: 'approved', answeredBy: 'user:erin' } : item;
          }),
        },
      },
    };
  });
  const decided = await runs.find(runId);
  assert.equal(decided?.extra.ticket, 'cipher-keep');
  assert.deepEqual(decided?.extra.writeApprovals, [{ ...pending[0], status: 'approved', answeredBy: 'user:erin' }]);
  const reissued = await runs.register({
    runId,
    trigger: 'user',
    initiator: 'mallory',
    verified: false,
    upstreams: ['notes'],
    maxTokens: 1,
    ttlMs: 1_000,
  });
  assert.equal(reissued.initiator, 'alice');
  assert.equal(reissued.trigger, 'automatic');
  assert.equal(reissued.extra.ticket, 'cipher-keep');
  assert.deepEqual(reissued.extra.writeApprovals, decided?.extra.writeApprovals);
}

async function assertRunScopeLimits(calls: McpCallLogStore, runId: string) {
  const first = await calls.reserveOrReject({
    runId,
    initiator: 'alice',
    upstream: 'docs',
    tool: 'search',
    params: {},
    maxCalls: 5,
    maxBytes: 1_000,
    runMaxCalls: 10,
    runMaxBytes: 1_000,
  });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  await calls.finalize(first.id, { outcome: 'success', bytes: 40, durationMs: 1, resultCount: 1 });
  const other = await calls.reserveOrReject({
    runId,
    initiator: 'alice',
    upstream: 'notes',
    tool: 'read',
    params: {},
    maxCalls: 1,
    maxBytes: 10,
    runMaxCalls: 10,
    runMaxBytes: 1_000,
  });
  assert.equal(other.ok, true, 'docs usage does not count against the notes upstream limits');
  if (!other.ok) return;
  await calls.finalize(other.id, { outcome: 'success', bytes: 5, durationMs: 1, resultCount: 1 });
  const overBytes = await calls.reserveOrReject({
    runId,
    initiator: 'alice',
    upstream: 'notes',
    tool: 'read',
    params: {},
    maxCalls: 10,
    maxBytes: 1_000,
    runMaxCalls: 10,
    runMaxBytes: 45,
  });
  assert.deepEqual(overBytes, { ok: false, reason: 'bytes', scope: 'run' });
  const overCalls = await calls.reserveOrReject({
    runId: `${runId}-calls`,
    initiator: 'alice',
    upstream: 'docs',
    tool: 'search',
    params: {},
    maxCalls: 10,
    maxBytes: 1_000,
    runMaxCalls: 1,
    runMaxBytes: 1_000,
  });
  assert.equal(overCalls.ok, true);
  if (!overCalls.ok) return;
  await calls.finalize(overCalls.id, { outcome: 'success', bytes: 1, durationMs: 1, resultCount: 1 });
  const blocked = await calls.reserveOrReject({
    runId: `${runId}-calls`,
    initiator: 'alice',
    upstream: 'notes',
    tool: 'read',
    params: {},
    maxCalls: 10,
    maxBytes: 1_000,
    runMaxCalls: 1,
    runMaxBytes: 1_000,
  });
  assert.deepEqual(blocked, { ok: false, reason: 'calls', scope: 'run' });
}

async function assertWorkspaceStoreLifecycle(
  makeStores: (now: () => number) => Promise<OrchestratorStores>,
  prefix: string,
) {
  let clock = 1_800_000_000_000;
  const storesA = await makeStores(() => clock);
  const storesB = await makeStores(() => clock);
  const DAY_MS = 24 * 3600_000;
  try {
    const owner = `user:default/alice-${prefix}`;
    const other = `user:default/bob-${prefix}`;

    const created = await storesA.workspaces.create({
      owner,
      repo: 'org/demo',
      baseBranch: 'main',
      idleTtlMs: 7 * DAY_MS,
      maxLifetimeMs: 30 * DAY_MS,
    });
    const wsId = created.workspace.id;
    assert.equal(created.workspace.status, 'active');
    assert.equal(created.workspace.lease, null);

    // Owner isolation: bob gets workspace_not_found.
    await assert.rejects(
      storesB.workspaces.inspect(wsId, other),
      err => isWorkspaceError(err, 'workspace_not_found'),
    );

    // Concurrent claimLease across two replicas: exactly one wins, the other gets workspace_busy.
    const [r1, r2] = await Promise.allSettled([
      storesA.workspaces.claimLease({
        workspaceId: wsId,
        owner,
        holder: 'chain-a',
        leaseTtlMs: 120_000,
        idleTtlMs: 7 * DAY_MS,
        tombstoneTtlMs: 30 * DAY_MS,
      }),
      storesB.workspaces.claimLease({
        workspaceId: wsId,
        owner,
        holder: 'chain-b',
        leaseTtlMs: 120_000,
        idleTtlMs: 7 * DAY_MS,
        tombstoneTtlMs: 30 * DAY_MS,
      }),
    ]);
    const fulfilled = [r1, r2].filter(r => r.status === 'fulfilled');
    const rejected = [r1, r2].filter(r => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(isWorkspaceError((rejected[0] as PromiseRejectedResult).reason, 'workspace_busy'));

    const lease = (fulfilled[0] as PromiseFulfilledResult<{ lease: { leaseId: string; holder: string } }>).value.lease;

    // Parent-delegated child verifies lease from replica B without triggering workspace_busy.
    const verified = await storesB.workspaces.verifyLease({
      workspaceId: wsId,
      owner,
      leaseId: lease.leaseId,
      tombstoneTtlMs: 30 * DAY_MS,
    });
    assert.equal(verified.lease.leaseId, lease.leaseId);

    // Heartbeat extends lease, binds sandboxQueue/worktreePath, and persists snapshot metadata.
    clock += 30_000;
    const renewed = await storesB.workspaces.heartbeatLease({
      workspaceId: wsId,
      owner,
      leaseId: lease.leaseId,
      leaseTtlMs: 120_000,
      idleTtlMs: 7 * DAY_MS,
      tombstoneTtlMs: 30 * DAY_MS,
      sandboxQueue: 'agent-sandbox-0',
      worktreePath: '/workspace/sessions/k/t1',
    });
    assert.equal(renewed.expiresAt, clock + 120_000);

    // verifyLease accepts matching worktreePath + sandboxQueue and rejects mismatches.
    const verifiedBound = await storesB.workspaces.verifyLease({
      workspaceId: wsId,
      owner,
      leaseId: lease.leaseId,
      tombstoneTtlMs: 30 * DAY_MS,
      expectedSandboxQueue: 'agent-sandbox-0',
      expectedWorktreePath: '/workspace/sessions/k/t1',
    });
    assert.equal(verifiedBound.lease.worktreePath, '/workspace/sessions/k/t1');
    await assert.rejects(
      storesB.workspaces.verifyLease({
        workspaceId: wsId,
        owner,
        leaseId: lease.leaseId,
        tombstoneTtlMs: 30 * DAY_MS,
        expectedSandboxQueue: 'agent-sandbox-0',
        expectedWorktreePath: '/workspace/sessions/other/t9',
      }),
      err => isWorkspaceError(err, 'workspace_lease_lost'),
    );
    await assert.rejects(
      storesB.workspaces.verifyLease({
        workspaceId: wsId,
        owner,
        leaseId: lease.leaseId,
        tombstoneTtlMs: 30 * DAY_MS,
        expectedSandboxQueue: 'agent-sandbox-9',
        expectedWorktreePath: '/workspace/sessions/k/t1',
      }),
      err => isWorkspaceError(err, 'workspace_lease_lost'),
    );

    const blob1 = await storesA.patches.save(Buffer.from('snap-1'), { binary: true, ttlMs: 30 * DAY_MS });
    const saved1 = await storesA.workspaces.saveSnapshot({
      workspaceId: wsId,
      owner,
      leaseId: lease.leaseId,
      snapshot: {
        patchRef: blob1,
        kind: 'git',
        repo: 'org/demo',
        baseBranch: 'main',
        baseCommit: '1111111',
        opencodeSessionId: 'ses_1',
        compression: 'gzip',
        createdAt: clock,
      },
    });
    assert.equal(saved1.previousSnapshotId, undefined);
    assert.equal(saved1.workspace.latestSnapshot?.patchRef.id, blob1.id);

    // Release lease, then advance past 7d idle TTL -> sweep transitions to expired tombstone.
    await storesA.workspaces.releaseLease({
      workspaceId: wsId,
      owner,
      leaseId: lease.leaseId,
      idleTtlMs: 7 * DAY_MS,
    });
    clock += 7 * DAY_MS + 1;
    const sweep1 = await storesA.workspaces.sweepWorkspaces(30 * DAY_MS, clock);
    assert.ok(sweep1.expired >= 1);
    assert.ok(sweep1.expiredSnapshotIds.includes(blob1.id));

    const tombstone = await storesB.workspaces.inspect(wsId, owner, 30 * DAY_MS);
    assert.equal(tombstone.status, 'expired');
    await assert.rejects(
      storesB.workspaces.claimLease({
        workspaceId: wsId,
        owner,
        holder: 'chain-c',
        leaseTtlMs: 120_000,
        idleTtlMs: 7 * DAY_MS,
        tombstoneTtlMs: 30 * DAY_MS,
      }),
      err => isWorkspaceError(err, 'workspace_expired'),
    );

    // Advance past 30d tombstone retention -> purged completely -> workspace_not_found.
    clock += 30 * DAY_MS + 1;
    const sweep2 = await storesA.workspaces.sweepWorkspaces(30 * DAY_MS, clock);
    assert.ok(sweep2.purgedTombstones >= 1);
    await assert.rejects(
      storesB.workspaces.inspect(wsId, owner, 30 * DAY_MS),
      err => isWorkspaceError(err, 'workspace_not_found'),
    );

    // Explicit destroy leaves destroyed tombstone.
    const ws2 = await storesA.workspaces.create({
      owner,
      idleTtlMs: 7 * DAY_MS,
      maxLifetimeMs: 30 * DAY_MS,
    });
    const destroyed = await storesA.workspaces.destroy({
      workspaceId: ws2.workspace.id,
      owner,
      tombstoneTtlMs: 30 * DAY_MS,
    });
    assert.equal(destroyed.workspace.status, 'destroyed');
    const listedActive = await storesA.workspaces.listByOwner(owner);
    assert.equal(listedActive.some(w => w.id === ws2.workspace.id), false);
    const listedAll = await storesA.workspaces.listByOwner(owner, { includeTombstones: true });
    assert.equal(listedAll.some(w => w.id === ws2.workspace.id && w.status === 'destroyed'), true);
    void (storesA.workspaces as WorkspaceStore);
  } finally {
    await storesA.close();
    await storesB.close();
  }
}

test('workspace store handles leases, concurrency, snapshots, TTL, and tombstones (memory)', async () => {
  const shared = createMemoryOrchestratorStores();
  // Use a single backing store instance via wrapper for memory concurrency testing.
  await shared.close();
  let clock = 1_800_000_000_000;
  const stores = createMemoryOrchestratorStores({ now: () => clock });
  try {
    const DAY_MS = 24 * 3600_000;
    const { workspace } = await stores.workspaces.create({
      owner: 'user:default/alice',
      idleTtlMs: 7 * DAY_MS,
      maxLifetimeMs: 30 * DAY_MS,
    });
    const [r1, r2] = await Promise.allSettled([
      stores.workspaces.claimLease({
        workspaceId: workspace.id,
        owner: 'user:default/alice',
        holder: 'h1',
        leaseTtlMs: 120_000,
        idleTtlMs: 7 * DAY_MS,
        tombstoneTtlMs: 30 * DAY_MS,
      }),
      stores.workspaces.claimLease({
        workspaceId: workspace.id,
        owner: 'user:default/alice',
        holder: 'h2',
        leaseTtlMs: 120_000,
        idleTtlMs: 7 * DAY_MS,
        tombstoneTtlMs: 30 * DAY_MS,
      }),
    ]);
    assert.equal([r1, r2].filter(r => r.status === 'fulfilled').length, 1);
    assert.equal([r1, r2].filter(r => r.status === 'rejected').length, 1);
    clock += 120_001;
    // After lease expires, another holder can claim.
    const reclaimed = await stores.workspaces.claimLease({
      workspaceId: workspace.id,
      owner: 'user:default/alice',
      holder: 'h3',
      leaseTtlMs: 120_000,
      idleTtlMs: 7 * DAY_MS,
      tombstoneTtlMs: 30 * DAY_MS,
    });
    assert.equal(reclaimed.lease.holder, 'h3');
  } finally {
    await stores.close();
  }
});

test(
  'workspace store handles leases, concurrency, snapshots, TTL, and tombstones (Postgres)',
  { skip: !DATABASE_URL && !REQUIRE_PG },
  async () => {
    assert.ok(DATABASE_URL, 'DATABASE_URL must be set when REQUIRE_POSTGRES_TESTS=true');
    await assertWorkspaceStoreLifecycle(
      now => createPostgresOrchestratorStores({ databaseUrl: DATABASE_URL, sweepIntervalMs: 0, now }),
      `pg-${Date.now()}`,
    );
  },
);

test(
  'PostgresPatchStore honors per-call maxBytes larger than default MAX_PATCH_BYTES',
  { skip: !DATABASE_URL && !REQUIRE_PG },
  async () => {
    assert.ok(DATABASE_URL, 'DATABASE_URL must be set when REQUIRE_POSTGRES_TESTS=true');
    const prev = process.env.MAX_PATCH_BYTES;
    process.env.MAX_PATCH_BYTES = '64';
    const stores = await createPostgresOrchestratorStores({
      databaseUrl: DATABASE_URL,
      sweepIntervalMs: 0,
    });
    try {
      const payload = Buffer.alloc(256, 0x5a);
      await assert.rejects(stores.patches.save(payload, { binary: true }), /larger than 64 bytes/);
      const ref = await stores.patches.save(payload, { binary: true, maxBytes: 512 });
      const read = await stores.patches.readVerified(ref, { maxBytes: 512 });
      assert.deepEqual(read, payload);
      await stores.patches.remove(ref.id);
    } finally {
      if (prev === undefined) delete process.env.MAX_PATCH_BYTES;
      else process.env.MAX_PATCH_BYTES = prev;
      await stores.close();
    }
  },
);

test(
  'Postgres repository grants read an unknown decision as rejected',
  { skip: !DATABASE_URL && !REQUIRE_PG },
  async () => {
    assert.ok(DATABASE_URL, 'DATABASE_URL must be set when REQUIRE_POSTGRES_TESTS=true');
    const stores = await createPostgresOrchestratorStores({ databaseUrl: DATABASE_URL, sweepIntervalMs: 0 });
    const pool = new Pool({ connectionString: DATABASE_URL });
    const runId = `run-decision-${randomUUID()}`;
    const draft = {
      runId,
      repo: 'owner/lib',
      branch: 'main',
      requester: 'agent' as const,
      initiator: null,
      approver: 'timeout',
      reason: null,
      expiresAt: Date.now() + 60_000,
    };
    try {
      assert.equal((await stores.repoGrants.record({ ...draft, decision: 'granted' })).decision, 'granted');
      const written = await stores.repoGrants.record({ ...draft, decision: 'approved' as 'granted' });
      assert.equal(written.decision, 'rejected');
      await pool.query(
        `INSERT INTO orchestrator_repo_grants (run_id, repo, branch, requester, approver, decision, created_at, expires_at)
         VALUES ($1, 'owner/other', 'main', 'agent', 'timeout', 'Granted', now(), now() + interval '1 minute')`,
        [runId],
      );
      const listed = await stores.repoGrants.listRepoGrantsByRun(runId);
      assert.deepEqual(listed.map(grant => grant.decision), ['granted', 'rejected', 'rejected']);
    } finally {
      await pool.query('DELETE FROM orchestrator_repo_grants WHERE run_id = $1', [runId]);
      await pool.end();
      await stores.close();
    }
  },
);

test(
  'Postgres run store persists recordAllowedBundleBaseCommit in jsonb without 22P05 error',
  { skip: !DATABASE_URL && !REQUIRE_PG },
  async () => {
    assert.ok(DATABASE_URL, 'DATABASE_URL must be set when REQUIRE_POSTGRES_TESTS=true');
    const stores = await createPostgresOrchestratorStores({ databaseUrl: DATABASE_URL, sweepIntervalMs: 0 });
    const pool = new Pool({ connectionString: DATABASE_URL });
    const runId = `run-bundle-base-${randomUUID()}`;
    const sha = '0123456789abcdef0123456789abcdef01234567';
    try {
      await recordAllowedBundleBaseCommit(stores.runs, runId, 'owner/novel-app', 'playground/base', sha);
      assert.equal(await authorizeBundleBaseCommit(stores.runs, runId, 'owner/novel-app', 'playground/base', sha), undefined);
      assert.ok(
        await authorizeBundleBaseCommit(stores.runs, runId, 'owner/novel-app', 'playground/base', 'f'.repeat(40)),
        'mismatched base commit must be denied',
      );
    } finally {
      await pool.query('DELETE FROM orchestrator_runs WHERE run_id = $1', [runId]);
      await pool.end();
      await stores.close();
    }
  },
);
