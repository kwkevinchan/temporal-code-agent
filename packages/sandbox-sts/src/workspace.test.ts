import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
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
    { checkoutBranch: 'a..b' }, { checkoutBranch: '--upload-pack=x' }, { checkoutBranch: 'a b' },
  ]) {
    assert.throws(() => check({ ...good, ...bad }), Error, JSON.stringify(bad));
  }
  assert.equal(check({ ...good, baseBranch: 'release/1.2-x' }).name, 'name');
  assert.equal(check({ ...good, checkoutBranch: 'code-agent/ws-1' }).name, 'name');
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

test('writePatchFile excludes .code-agent/question.md from the staged diff', async () => {
  const { writePatchFile } = await import('./workspace');
  const repoDir = mkdtempSync(join(tmpdir(), 'ws-question-'));
  const patchPath = `${repoDir}.patch`;
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  try {
    await run('git', ['init', '-b', 'main'], { cwd: repoDir, env: gitEnv });
    await writeFile(join(repoDir, 'README.md'), 'hello\n');
    await run('git', ['add', '-A'], { cwd: repoDir, env: gitEnv });
    await run('git', ['commit', '-m', 'init'], { cwd: repoDir, env: gitEnv });

    await mkdir(join(repoDir, '.code-agent'), { recursive: true });
    await writeFile(join(repoDir, '.code-agent', 'question.md'), 'which API?\n');
    await writeFile(join(repoDir, 'src.ts'), 'export const n = 1;\n');
    const written = await writePatchFile(repoDir, patchPath);
    assert.ok(written);
    const patch = await readFile(written.filePath, 'utf8');
    assert.match(patch, /src\.ts/);
    assert.equal(patch.includes('question.md'), false);
    assert.equal(patch.includes('which API'), false);
    const question = await readFile(join(repoDir, '.code-agent', 'question.md'), 'utf8');
    assert.equal(question, 'which API?\n');
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(patchPath, { force: true });
  }
});

test('prepare checks out checkoutBranch from a private-repo bundle instead of baseBranch', async () => {
  const { prepare } = await import('./workspace');
  const seedDir = mkdtempSync(join(tmpdir(), 'ws-prepare-seed-'));
  const bundlePath = join(seedDir, 'repo.bundle');
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  try {
    await run('git', ['init', '-b', 'main'], { cwd: seedDir, env: gitEnv });
    await writeFile(join(seedDir, 'README.md'), 'base\n');
    await run('git', ['add', '-A'], { cwd: seedDir, env: gitEnv });
    await run('git', ['commit', '-m', 'on main'], { cwd: seedDir, env: gitEnv });
    await run('git', ['checkout', '-b', 'code-agent/ws-1'], { cwd: seedDir, env: gitEnv });
    await writeFile(join(seedDir, 'README.md'), 'on-target-branch\n');
    await run('git', ['add', '-A'], { cwd: seedDir, env: gitEnv });
    await run('git', ['commit', '-m', 'on target'], { cwd: seedDir, env: gitEnv });
    await run('git', ['bundle', 'create', bundlePath, 'code-agent/ws-1'], { cwd: seedDir, env: gitEnv });

    const bundleBytes = await readFile(bundlePath);
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.end(bundleBytes);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    try {
      const prepared = await prepare({
        ...good,
        taskId: 'checkoutbr01',
        checkoutBranch: 'code-agent/ws-1',
        bundleUrl: `http://127.0.0.1:${port}/bundle`,
        runKey: 'rk',
      });
      const headFile = await readFile(join(prepared.path, 'README.md'), 'utf8');
      assert.equal(headFile, 'on-target-branch\n');
      const subject = (await run('git', ['log', '-1', '--format=%s'], { cwd: prepared.path })).stdout.trim();
      assert.equal(subject, 'on target');
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    }
  } finally {
    await rm(seedDir, { recursive: true, force: true });
  }
});
