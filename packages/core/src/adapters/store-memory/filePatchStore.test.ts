import { strict as assert } from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ApplicationFailure } from '@temporalio/activity';
import { orchestratorActivities } from '../../orchestrator/activities';
import { PatchStore } from './filePatchStore';
import { LlmProxy } from '../http/orchestratorHttpServer';

test('PatchStore handles >2 MB patches and removes them after verified read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'patch-store-'));
  try {
    const store = new PatchStore({ dir });
    const bigPatch = Buffer.from(
      `diff --git a/big.txt b/big.txt\n+${'A'.repeat(2_600_000)}\n`,
      'utf8',
    );
    assert.ok(bigPatch.byteLength > 2_500_000);

    const ref = await store.save(bigPatch);
    assert.equal(ref.bytes, bigPatch.byteLength);
    assert.match(ref.id, /^patch-[a-f0-9]{32}$/);
    assert.match(ref.sha256, /^[a-f0-9]{64}$/);
    assert.ok(JSON.stringify(ref).length < 200, 'patchRef stays tiny for workflow history');

    const loaded = await store.readVerified(ref);
    assert.equal(loaded.byteLength, bigPatch.byteLength);
    assert.ok(loaded.equals(bigPatch));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pushAndOpenPR fails and never pushes when patch sha256 or content does not match', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'patch-verify-'));
  try {
    const store = new PatchStore({ dir });
    const ref = await store.save(Buffer.from('diff --git a/a.ts b/a.ts\n+export const a = 1;\n'));

    let pushed = 0;
    const acts = orchestratorActivities(undefined, 'http://orchestrator:8080/v1', undefined, store, async () => {
      pushed += 1;
      return { branchUrl: '', compareUrl: '', sha: 'abc', files: [] };
    });

    // 1) Wrong sha256 in patchRef
    await assert.rejects(
      acts.pushAndOpenPR({
        repo: 'owner/repo',
        baseBranch: 'main',
        branch: 'code-agent/w-1',
        patchRef: { ...ref, sha256: '0'.repeat(64) },
        title: 'test',
      }),
      /sha256 mismatch/,
    );
    assert.equal(pushed, 0, 'push must not run on sha256 mismatch');

    // 2) Tampered file on disk with same byte length
    const tampered = Buffer.from('diff --git a/a.ts b/a.ts\n+export const a = 2;\n');
    assert.equal(tampered.byteLength, ref.bytes);
    await writeFile(join(dir, `${ref.id}.patch`), tampered);

    await assert.rejects(
      acts.pushAndOpenPR({
        repo: 'owner/repo',
        baseBranch: 'main',
        branch: 'code-agent/w-1',
        patchRef: ref,
        title: 'test',
      }),
      /sha256 mismatch/,
    );
    assert.equal(pushed, 0, 'push must not run when stored patch was tampered');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('POST /patches authenticates with runKey, enforces size limit, and feeds pushAndOpenPR', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'patch-http-'));
  const store = new PatchStore({ dir, maxBytes: 4 * 1024 * 1024 });
  const proxy = new LlmProxy({
    upstreamBaseUrl: 'http://127.0.0.1:1/v1',
    upstreamKey: 'REAL',
    model: 'm',
    savePatch: data => store.save(data),
    maxPatchBytes: store.maxBytes,
  });
  const port = await proxy.listen(0, '127.0.0.1');
  try {
    const patchBody = Buffer.from(`diff --git a/lock.txt b/lock.txt\n+${'B'.repeat(2_300_000)}\n`);

    // Unauthenticated upload is refused.
    const unauth = await fetch(`http://127.0.0.1:${port}/patches`, {
      method: 'POST',
      headers: { authorization: 'Bearer rk-invalid' },
      body: patchBody,
    });
    assert.equal(unauth.status, 401);

    // Valid run key uploads >2 MB patch and receives tiny PatchRef.
    const key = await proxy.issue('wf-big/1', 60_000, 10_000);
    const okRes = await fetch(`http://127.0.0.1:${port}/patches`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/octet-stream' },
      body: patchBody,
    });
    assert.equal(okRes.status, 201);
    const ref = await okRes.json();
    assert.equal(ref.bytes, patchBody.byteLength);

    // Oversized upload is rejected with 413.
    const tooBig = Buffer.alloc(store.maxBytes + 10, 0x61);
    const bigRes = await fetch(`http://127.0.0.1:${port}/patches`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}` },
      body: tooBig,
    });
    assert.equal(bigRes.status, 413);

    // pushAndOpenPR verifies sha256, passes full Buffer to git push, and removes stored file.
    let receivedPatch: string | Buffer | undefined;
    const acts = orchestratorActivities(proxy, `http://127.0.0.1:${port}/v1`, undefined, store, async input => {
      receivedPatch = input.patch;
      return { branchUrl: 'https://example/b', compareUrl: 'https://example/c', sha: '123', files: ['lock.txt'] };
    });
    const pushed = await acts.pushAndOpenPR({
      repo: 'owner/repo',
      baseBranch: 'main',
      branch: 'code-agent/w-1',
      patchRef: ref,
      title: 'big patch',
    });
    assert.equal(pushed.sha, '123');
    assert.ok(Buffer.isBuffer(receivedPatch));
    assert.equal(receivedPatch.byteLength, patchBody.byteLength);
    assert.ok(receivedPatch.equals(patchBody));

    // Stored patch was cleaned up after push.
    await assert.rejects(store.readVerified(ref));
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('pushAndOpenPR keeps patch across transient push failure and removes it on retry success', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'patch-retry-'));
  try {
    const store = new PatchStore({ dir });
    const ref = await store.save(Buffer.from('diff --git a/a.ts b/a.ts\n+export const ok = true;\n'));
    let attempts = 0;
    const acts = orchestratorActivities(undefined, 'http://orchestrator:8080/v1', undefined, store, async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('transient ssh error');
      return { branchUrl: 'https://example/b', compareUrl: 'https://example/c', sha: 'ok', files: ['a.ts'] };
    });

    await assert.rejects(
      acts.pushAndOpenPR({
        repo: 'owner/repo',
        baseBranch: 'main',
        branch: 'code-agent/w-1',
        patchRef: ref,
        title: 'retry test',
      }),
      /transient ssh error/,
    );

    // Retry still finds the verified patch and succeeds, then removes it.
    const pushed = await acts.pushAndOpenPR({
      repo: 'owner/repo',
      baseBranch: 'main',
      branch: 'code-agent/w-1',
      patchRef: ref,
      title: 'retry test',
    });
    assert.equal(pushed.sha, 'ok');
    assert.equal(attempts, 2);
    await assert.rejects(store.readVerified(ref));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pushAndOpenPR turns missing patch ENOENT into non-retryable PatchNotFound without pushing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'patch-missing-'));
  try {
    const store = new PatchStore({ dir });
    let pushed = 0;
    const acts = orchestratorActivities(undefined, 'http://orchestrator:8080/v1', undefined, store, async () => {
      pushed += 1;
      return { branchUrl: '', compareUrl: '', sha: 'x', files: [] };
    });

    const missingRef = {
      id: `patch-${'a'.repeat(32)}`,
      bytes: 42,
      sha256: 'b'.repeat(64),
    };
    await assert.rejects(
      acts.pushAndOpenPR({
        repo: 'owner/repo',
        baseBranch: 'main',
        branch: 'code-agent/w-1',
        patchRef: missingRef,
        title: 'missing patch',
      }),
      (err: unknown) => {
        assert.ok(err instanceof ApplicationFailure);
        assert.equal(err.nonRetryable, true);
        assert.equal(err.type, 'PatchNotFound');
        assert.ok(err.message.includes(missingRef.id));
        return true;
      },
    );
    assert.equal(pushed, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
