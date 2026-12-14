import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { LlmProxy } from '../proxy';
import {
  createMemoryOrchestratorStores,
  createOrchestratorStoresFromEnv,
  createPostgresOrchestratorStores,
} from './index';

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

  clock += 20_000;
  const swept = await stores.sweepExpired(clock);
  assert.equal(swept.runKeys, 1);
  assert.equal(swept.jtis, 1);
  assert.equal(await stores.runKeys.findByKey(key), undefined);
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

      // 2. Concurrent usage increments from A and B sum atomically and enforce maxTokens (429).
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
      assert.equal(overLimit.status, 429, 'must reject once atomic total reaches maxTokens');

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

      // 5. Expired rows are cleaned up by sweepExpired.
      clock += 120_000;
      const swept = await storeA.sweepExpired(clock);
      assert.ok(swept.runKeys >= 2, `expected >=2 swept runKeys, got ${swept.runKeys}`);
      assert.ok(swept.patches >= 1, `expected >=1 swept patches, got ${swept.patches}`);
      assert.ok(swept.jtis >= 1, `expected >=1 swept jtis, got ${swept.jtis}`);
      assert.equal(await storeB.runKeys.findByKey(key1), undefined);
      await assert.rejects(storeB.patches.readVerified(ref), (err: NodeJS.ErrnoException) => err.code === 'ENOENT');
    } finally {
      await proxyA.close();
      await proxyB.close();
      await upstream.close();
      await storeA.close();
      await storeB.close();
    }
  },
);
