import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Before the first import of ./workspace, which reads it once.
process.env.WORKSPACE_ROOT = mkdtempSync(join(tmpdir(), 'ws-'));

const good = { workspaceKey: 'billing', repo: 'owner/name', baseBranch: 'main', taskId: 'ab12cd34' };

test('input that could escape the workspace or inject options is refused', async () => {
  const { check } = await import('./workspace');
  assert.deepEqual(check(good), { owner: 'owner', name: 'name' });
  for (const bad of [
    { workspaceKey: '../etc' }, { workspaceKey: 'A' }, { workspaceKey: 'a/b' }, { workspaceKey: '' },
    { taskId: '../x' },
    { repo: 'owner' }, { repo: '../x' }, { repo: 'a/b/c' }, { repo: 'a/..' }, { repo: 'a/b;rm' },
    { baseBranch: '--upload-pack=x' }, { baseBranch: 'a..b' }, { baseBranch: '' }, { baseBranch: 'a b' },
  ]) {
    assert.throws(() => check({ ...good, ...bad }), Error, JSON.stringify(bad));
  }
  assert.equal(check({ ...good, baseBranch: 'release/1.2-x' }).name, 'name');
});

test('only workspaces idle for 24 hours are collected', async () => {
  const { collectGarbage } = await import('./workspace');
  const root = process.env.WORKSPACE_ROOT!;
  const age = async (key: string, hours: number) => {
    const dir = join(root, 'sessions', key);
    await mkdir(join(dir, 'task1'), { recursive: true });
    const when = new Date(Date.now() - hours * 3600_000);
    await utimes(dir, when, when);
  };
  await age('old', 25);
  await age('fresh', 23);
  assert.deepEqual(await collectGarbage(), ['old']);
  await stat(join(root, 'sessions', 'fresh'));
  await assert.rejects(stat(join(root, 'sessions', 'old')));
});

test('writePatchFile streams >2 MB patches with sha256 and enforces maxBytes', async () => {
  const { writePatchFile } = await import('./workspace');
  const repoDir = mkdtempSync(join(tmpdir(), 'ws-patch-'));
  const patchPath = `${repoDir}.patch`;
  try {
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    await run('git', ['init', '-b', 'main'], { cwd: repoDir, env: gitEnv });
    await writeFile(join(repoDir, 'README.md'), 'hello\n');
    await run('git', ['add', '-A'], { cwd: repoDir, env: gitEnv });
    await run('git', ['commit', '-m', 'init'], { cwd: repoDir, env: gitEnv });

    // No changes returns undefined and leaves no patch file.
    assert.equal(await writePatchFile(repoDir, patchPath), undefined);
    await assert.rejects(stat(patchPath));

    // >2 MB change writes a verified patch file on disk.
    await writeFile(join(repoDir, 'big.txt'), `${'X'.repeat(2_200_000)}\n`);
    const written = await writePatchFile(repoDir, patchPath);
    assert.ok(written);
    assert.ok(written.bytes > 2_200_000);
    const onDisk = await readFile(written.filePath);
    assert.equal(onDisk.byteLength, written.bytes);
    assert.equal(createHash('sha256').update(onDisk).digest('hex'), written.sha256);

    // Exceeding maxBytes throws and removes the partial file.
    await assert.rejects(writePatchFile(repoDir, patchPath, 1_000_000), /larger than 1000000 bytes/);
    await assert.rejects(stat(patchPath));
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(patchPath, { force: true });
  }
});
