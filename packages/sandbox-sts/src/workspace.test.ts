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
  assert.deepEqual(check({ ...good, repo: 'corp/sub/app' }), { owner: 'corp/sub', name: 'app' });
  assert.deepEqual(check({ ...good, repo: 'corp/group/subgroup/team/service/app' }), {
    owner: 'corp/group/subgroup/team/service',
    name: 'app',
  });
  for (const bad of [
    { workspaceKey: '../etc' }, { workspaceKey: 'A' }, { workspaceKey: 'a/b' }, { workspaceKey: '' },
    { taskId: '../x' },
    { repo: 'owner' }, { repo: 'only-one' }, { repo: '../x' }, { repo: 'a/..' }, { repo: 'a/./b' },
    { repo: 'a/b/../c' }, { repo: 'a//b' }, { repo: '/a/b' }, { repo: 'a/b/' }, { repo: 'a/b;rm' },
    { repo: 'a/*' },
    { baseBranch: '--upload-pack=x' }, { baseBranch: 'a..b' }, { baseBranch: '' }, { baseBranch: 'a b' },
    { checkoutBranch: 'a..b' }, { checkoutBranch: '--upload-pack=x' }, { checkoutBranch: 'a b' },
  ]) {
    assert.throws(() => check({ ...good, ...bad }), Error, JSON.stringify(bad));
  }
  assert.equal(check({ ...good, baseBranch: 'release/1.2-x' }).name, 'name');
  assert.equal(check({ ...good, checkoutBranch: 'code-agent/ws-1' }).name, 'name');
});

test('collectGarbage reclaims idle tasks per taskId even under a frequently used workspaceKey', async () => {
  const { collectGarbage } = await import('./gc');
  const root = process.env.WORKSPACE_ROOT!;
  const ageTask = async (key: string, taskId: string, hours: number) => {
    const taskDir = join(root, 'sessions', key, taskId);
    await mkdir(taskDir, { recursive: true });
    await writeFile(join(root, 'sessions', key, `${taskId}.source.json`), JSON.stringify({ repo: 'owner/name' }));
    const when = new Date(Date.now() - hours * 3600_000);
    await utimes(taskDir, when, when);
  };
  await ageTask('old', 'task1', 25);
  await ageTask('fresh', 'task1', 23);
  // Frequently used key with one expired task and one active task: parent dir mtime is fresh,
  // yet the expired task must still be collected.
  await ageTask('busy', 'oldtask', 25);
  await ageTask('busy', 'newtask', 1);

  await mkdir(join(root, 'refs', 'old', 'task1'), { recursive: true });
  await writeFile(join(root, 'refs', 'old', 'task1', 'keep.txt'), 'old-ref\n');
  await run('chmod', ['-R', 'a-w', join(root, 'refs', 'old')]);
  await mkdir(join(root, 'refs', 'fresh', 'task1'), { recursive: true });
  await writeFile(join(root, 'refs', 'fresh', 'task1', 'keep.txt'), 'fresh-ref\n');
  await mkdir(join(root, 'refs', 'busy', 'oldtask'), { recursive: true });
  await writeFile(join(root, 'refs', 'busy', 'oldtask', 'keep.txt'), 'busy-old-ref\n');
  await mkdir(join(root, 'refs', 'busy', 'newtask'), { recursive: true });
  await writeFile(join(root, 'refs', 'busy', 'newtask', 'keep.txt'), 'busy-new-ref\n');
  await mkdir(join(root, 'refs', 'orphan', 'task'), { recursive: true });
  await writeFile(join(root, 'refs', 'orphan', 'task', 'keep.txt'), 'orphan-ref\n');

  const removed = (await collectGarbage()).sort();
  assert.deepEqual(removed, ['busy/oldtask', 'old/task1']);

  await stat(join(root, 'sessions', 'fresh', 'task1'));
  await stat(join(root, 'sessions', 'busy', 'newtask'));
  await assert.rejects(stat(join(root, 'sessions', 'busy', 'oldtask')));
  await assert.rejects(stat(join(root, 'sessions', 'busy', 'oldtask.source.json')));
  await assert.rejects(stat(join(root, 'sessions', 'old')));
  await assert.rejects(stat(join(root, 'refs', 'old')));
  await assert.rejects(stat(join(root, 'refs', 'busy', 'oldtask')));
  assert.equal(await readFile(join(root, 'refs', 'busy', 'newtask', 'keep.txt'), 'utf8'), 'busy-new-ref\n');
  assert.equal(await readFile(join(root, 'refs', 'fresh', 'task1', 'keep.txt'), 'utf8'), 'fresh-ref\n');
  await assert.rejects(stat(join(root, 'refs', 'orphan')));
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

test('writePatchFile excludes .code-agent/memory.md from the staged diff', async () => {
  const { writePatchFile } = await import('./workspace');
  const repoDir = mkdtempSync(join(tmpdir(), 'ws-memory-'));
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
    await writeFile(join(repoDir, '.code-agent', 'memory.md'), '- remember this\n');
    await writeFile(join(repoDir, 'src.ts'), 'export const n = 1;\n');
    const written = await writePatchFile(repoDir, patchPath);
    assert.ok(written);
    const patch = await readFile(written.filePath, 'utf8');
    assert.match(patch, /src\.ts/);
    assert.equal(patch.includes('memory.md'), false);
    assert.equal(patch.includes('remember this'), false);
    const memory = await readFile(join(repoDir, '.code-agent', 'memory.md'), 'utf8');
    assert.equal(memory, '- remember this\n');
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

test('reference repositories are checked out read-only outside the worktree and stay out of the patch', async () => {
  const { syncReferenceRepos } = await import('./refRepos');
  const { writePatchFile } = await import('./workspace');
  const root = process.env.WORKSPACE_ROOT!;
  const seedDir = mkdtempSync(join(tmpdir(), 'ws-ref-seed-'));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const workspaceKey = 'refkey';
  const taskId = 'taskref01';
  const worktree = join(root, 'sessions', workspaceKey, taskId);
  try {
    await run('git', ['init', '-q', '-b', 'main'], { cwd: seedDir, env: gitEnv });
    await writeFile(join(seedDir, 'README.md'), 'from-main\n');
    await run('git', ['add', '-A'], { cwd: seedDir, env: gitEnv });
    await run('git', ['commit', '-q', '-m', 'main'], { cwd: seedDir, env: gitEnv });
    await run('git', ['bundle', 'create', join(seedDir, 'main.bundle'), 'main'], { cwd: seedDir, env: gitEnv });
    await run('git', ['checkout', '-q', '-b', 'dev'], { cwd: seedDir, env: gitEnv });
    await writeFile(join(seedDir, 'README.md'), 'from-dev\n');
    await writeFile(join(seedDir, 'REF_ONLY.txt'), 'reference-only-marker\n');
    await run('git', ['add', '-A'], { cwd: seedDir, env: gitEnv });
    await run('git', ['commit', '-q', '-m', 'dev'], { cwd: seedDir, env: gitEnv });
    await run('git', ['bundle', 'create', join(seedDir, 'dev.bundle'), 'dev'], { cwd: seedDir, env: gitEnv });
    const mainBundle = await readFile(join(seedDir, 'main.bundle'));
    const devBundle = await readFile(join(seedDir, 'dev.bundle'));

    let reposStatus = 200;
    let repos: Array<{ repo: string; branch: string; bundleUrl: string }> = [];
    const bundleHits: string[] = [];
    const server = createServer((req, res) => {
      const path = req.url?.split('?')[0] ?? '';
      if (path === '/repos') {
        res.writeHead(reposStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ repos }));
        return;
      }
      if (path.startsWith('/bundle/')) {
        bundleHits.push(path);
        if (path.includes('owner/bad')) {
          res.writeHead(500);
          res.end('no');
          return;
        }
        const body = path.endsWith('/dev') ? devBundle : mainBundle;
        res.writeHead(200);
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end('missing');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const bundleUrl = (repo: string, branch: string) => `${base}/bundle/${repo}/${encodeURIComponent(branch)}`;
    try {
      reposStatus = 404;
      const off = await syncReferenceRepos({
        workspaceKey,
        taskId,
        llmBaseUrl: `${base}/v1`,
        runKey: 'rk',
      });
      assert.deepEqual(off, { enabled: false, checkedOut: [] });
      await assert.rejects(stat(join(root, 'refs', workspaceKey)));

      const down = await syncReferenceRepos({
        workspaceKey: 'refdown',
        taskId: 'taskdown01',
        llmBaseUrl: 'http://127.0.0.1:1/v1',
        runKey: 'rk',
      });
      assert.equal(down.enabled, false);

      await mkdir(join(root, 'sessions', workspaceKey), { recursive: true });
      await writeFile(
        join(root, 'sessions', workspaceKey, `${taskId}.source.json`),
        JSON.stringify({ repo: 'owner/name', branch: 'main' }),
      );
      await run('git', ['init', '-q', '-b', 'main', worktree], { env: gitEnv });
      await writeFile(join(worktree, 'README.md'), 'worktree\n');
      await run('git', ['add', '-A'], { cwd: worktree, env: gitEnv });
      await run('git', ['commit', '-q', '-m', 'init'], { cwd: worktree, env: gitEnv });

      reposStatus = 200;
      repos = [
        { repo: 'owner/name', branch: 'main', bundleUrl: bundleUrl('owner/name', 'main') },
        { repo: 'owner/lib', branch: 'main', bundleUrl: bundleUrl('owner/lib', 'main') },
        { repo: 'owner/bad', branch: 'main', bundleUrl: bundleUrl('owner/bad', 'main') },
      ];
      const first = await syncReferenceRepos({
        workspaceKey,
        taskId,
        llmBaseUrl: `${base}/v1`,
        runKey: 'rk',
      });
      const dest = join(root, 'refs', workspaceKey, taskId, 'owner__lib');
      assert.equal(first.enabled, true);
      assert.equal(first.dir, join(root, 'refs', workspaceKey, taskId));
      assert.deepEqual(first.checkedOut, ['owner/lib']);
      assert.equal(bundleHits.some(hit => hit.includes('owner/name')), false);
      assert.equal(bundleHits.some(hit => hit.includes('owner/bad')), true);
      await assert.rejects(stat(join(root, 'refs', workspaceKey, taskId, 'owner__name')));
      await assert.rejects(stat(join(root, 'refs', workspaceKey, taskId, 'owner__bad')));
      assert.equal(dest.startsWith(worktree), false);
      assert.equal(await readFile(join(dest, 'README.md'), 'utf8'), 'from-main\n');
      const mode = (await stat(join(dest, 'README.md'))).mode;
      assert.equal(mode & 0o222, 0);
      assert.equal((await stat(dest)).mode & 0o222, 0);

      const libHits = () => bundleHits.filter(hit => hit.includes('owner/lib')).length;
      const libBefore = libHits();
      const second = await syncReferenceRepos({
        workspaceKey,
        taskId,
        llmBaseUrl: `${base}/v1`,
        runKey: 'rk',
      });
      assert.deepEqual(second.checkedOut, ['owner/lib']);
      assert.equal(libHits(), libBefore);

      repos = [{ repo: 'owner/lib', branch: 'dev', bundleUrl: bundleUrl('owner/lib', 'dev') }];
      const third = await syncReferenceRepos({
        workspaceKey,
        taskId,
        llmBaseUrl: `${base}/v1`,
        runKey: 'rk',
      });
      assert.deepEqual(third.checkedOut, ['owner/lib']);
      assert.equal(await readFile(join(dest, 'README.md'), 'utf8'), 'from-dev\n');
      assert.equal(await readFile(join(dest, 'REF_ONLY.txt'), 'utf8'), 'reference-only-marker\n');
      assert.equal((await stat(join(dest, 'REF_ONLY.txt'))).mode & 0o222, 0);

      await writeFile(join(worktree, 'changed.ts'), 'export const n = 1;\n');
      const patchPath = join(root, 'locks', 'ref-patch.diff');
      await mkdir(join(root, 'locks'), { recursive: true });
      const written = await writePatchFile(worktree, patchPath);
      assert.ok(written);
      const patch = await readFile(written.filePath, 'utf8');
      assert.match(patch, /changed\.ts/);
      assert.equal(patch.includes('reference-only-marker'), false);
      assert.equal(patch.includes('from-dev'), false);
      assert.equal(patch.includes('REF_ONLY'), false);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    }
  } finally {
    await rm(seedDir, { recursive: true, force: true });
  }
});

test('prepare handles multi-segment GitLab subgroup repos, colliding __ names, and >240-char paths safely', async () => {
  const { referenceRepoDirName } = await import('./refRepos');
  const { prepare, repoMirrorKey } = await import('./workspace');
  const root = process.env.WORKSPACE_ROOT!;
  const seedDir = mkdtempSync(join(tmpdir(), 'ws-multi-seed-'));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };

  async function makeBundle(name: string, content: string): Promise<Buffer> {
    const dir = join(seedDir, name);
    await mkdir(dir, { recursive: true });
    await run('git', ['init', '-q', '-b', 'main'], { cwd: dir, env: gitEnv });
    await writeFile(join(dir, 'REPO.txt'), `${content}\n`);
    await run('git', ['add', '-A'], { cwd: dir, env: gitEnv });
    await run('git', ['commit', '-q', '-m', `init ${name}`], { cwd: dir, env: gitEnv });
    const out = join(seedDir, `${name}.bundle`);
    await run('git', ['bundle', 'create', out, 'main'], { cwd: dir, env: gitEnv });
    return readFile(out);
  }

  try {
    const deepRepo = 'corp/group/subgroup/team/service/app';
    const longRepo = [
      'corp',
      'platform-group-segment-alpha-0123456789',
      'sub-organization-beta-0123456789',
      'engineering-division-gamma-0123456789',
      'payments-services-delta-0123456789',
      'settlement-worker-epsilon-0123456789',
      'regional-clearing-house-theta-0123456789',
      'ledger-api-service-zeta-0123456789',
    ].join('/');
    assert.ok(longRepo.length > 255, `expected >255 chars, got ${longRepo.length}`);

    const collideA = 'a__b/c';
    const collideB = 'a/b__c';

    // Mirror keys and lock/git filenames stay well under Linux's 255-byte limit and never collide.
    for (const repo of [deepRepo, longRepo, collideA, collideB]) {
      const key = repoMirrorKey(repo);
      assert.ok(Buffer.byteLength(`${key}.git`) <= 255);
      assert.ok(Buffer.byteLength(`mirror-${key}.lock`) <= 255);
      const refDir = referenceRepoDirName(repo);
      assert.ok(Buffer.byteLength(`${refDir}.branch`) <= 255);
      assert.ok(Buffer.byteLength(`${refDir}.bundle`) <= 255);
    }
    assert.notEqual(repoMirrorKey(collideA), repoMirrorKey(collideB));
    assert.notEqual(
      referenceRepoDirName(`${longRepo}-one`),
      referenceRepoDirName(`${longRepo}-two`),
    );

    const bundles = new Map<string, Buffer>([
      ['/deep', await makeBundle('deep', 'deep-repo')],
      ['/long', await makeBundle('long', 'long-repo')],
      ['/a', await makeBundle('a', 'collide-a')],
      ['/b', await makeBundle('b', 'collide-b')],
    ]);

    const server = createServer((req, res) => {
      const body = bundles.get(req.url ?? '');
      if (!body) {
        res.writeHead(404);
        res.end('missing');
        return;
      }
      res.writeHead(200);
      res.end(body);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const url = (p: string) => `http://127.0.0.1:${port}${p}`;

    try {
      // Multi-segment repo without bundleUrl is refused instead of cloning from GitHub
      await assert.rejects(
        prepare({ workspaceKey: 'multi', repo: deepRepo, baseBranch: 'main', taskId: 'nobundle01' }),
        /multi-segment repository paths require bundleUrl/,
      );

      // 6-segment subgroup repo succeeds via bundleUrl and records exact repo in .source.json
      const deepPrepared = await prepare({
        workspaceKey: 'multi',
        repo: deepRepo,
        baseBranch: 'main',
        taskId: 'deep01',
        bundleUrl: url('/deep'),
        runKey: 'rk',
      });
      assert.equal(await readFile(join(deepPrepared.path, 'REPO.txt'), 'utf8'), 'deep-repo\n');
      const deepSource = JSON.parse(
        await readFile(join(root, 'sessions', 'multi', 'deep01.source.json'), 'utf8'),
      );
      assert.deepEqual(deepSource, { repo: deepRepo, branch: 'main' });

      // >240-char repo succeeds without ENAMETOOLONG
      const longPrepared = await prepare({
        workspaceKey: 'multi',
        repo: longRepo,
        baseBranch: 'main',
        taskId: 'long01',
        bundleUrl: url('/long'),
        runKey: 'rk',
      });
      assert.equal(await readFile(join(longPrepared.path, 'REPO.txt'), 'utf8'), 'long-repo\n');

      // Colliding __ paths maintain separate bare mirrors without overwriting each other
      const prepA = await prepare({
        workspaceKey: 'multi',
        repo: collideA,
        baseBranch: 'main',
        taskId: 'cola01',
        bundleUrl: url('/a'),
        runKey: 'rk',
      });
      const prepB = await prepare({
        workspaceKey: 'multi',
        repo: collideB,
        baseBranch: 'main',
        taskId: 'colb01',
        bundleUrl: url('/b'),
        runKey: 'rk',
      });
      assert.equal(await readFile(join(prepA.path, 'REPO.txt'), 'utf8'), 'collide-a\n');
      assert.equal(await readFile(join(prepB.path, 'REPO.txt'), 'utf8'), 'collide-b\n');
      await stat(join(root, 'mirrors', `${repoMirrorKey(collideA)}.git`));
      await stat(join(root, 'mirrors', `${repoMirrorKey(collideB)}.git`));
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    }
  } finally {
    await rm(seedDir, { recursive: true, force: true });
  }
});

test('prepare fetches bundled refs/code-agent-base/* to restore a git snapshot after base branch advances or force-pushes', async () => {
  const { prepare } = await import('./workspace');
  const { packWorkspaceSnapshot } = await import('./snapshot');
  const { isWorkspaceError } = await import('@temporal-code-agent/core/workspaceTypes');
  const seedDir = mkdtempSync(join(tmpdir(), 'ws-basecommit-'));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  try {
    const repoDir = join(seedDir, 'origin');
    await mkdir(repoDir, { recursive: true });
    await run('git', ['init', '-q', '-b', 'main'], { cwd: repoDir, env: gitEnv });
    await writeFile(join(repoDir, 'app.txt'), 'line1: base-v1\n');
    await run('git', ['add', '-A'], { cwd: repoDir, env: gitEnv });
    await run('git', ['commit', '-q', '-m', 'v1'], { cwd: repoDir, env: gitEnv });
    const commit1 = (await run('git', ['rev-parse', 'HEAD'], { cwd: repoDir, env: gitEnv })).stdout.trim();

    // Capture a snapshot editing line1 on top of commit1.
    const snapWorktree = join(seedDir, 'snap-wt');
    await run('git', ['clone', '-q', repoDir, snapWorktree], { env: gitEnv });
    await writeFile(join(snapWorktree, 'app.txt'), 'line1: agent-edit-on-v1\n');
    const packed = await packWorkspaceSnapshot({ workdir: snapWorktree, repo: 'org/priv', baseBranch: 'main' });
    assert.equal(packed.envelope.baseCommit, commit1);

    // Simulate main moving to a completely diverged orphan commit (so commit1 is NOT reachable from refs/heads/main).
    await run('git', ['checkout', '-q', '--orphan', 'new-main'], { cwd: repoDir, env: gitEnv });
    await writeFile(join(repoDir, 'app.txt'), 'line1: completely-rewritten-v2\n');
    await run('git', ['add', '-A'], { cwd: repoDir, env: gitEnv });
    await run('git', ['commit', '-q', '-m', 'rewritten main'], { cwd: repoDir, env: gitEnv });
    await run('git', ['branch', '-M', 'new-main', 'main'], { cwd: repoDir, env: gitEnv });

    // Bundle 1: includes refs/heads/main AND refs/code-agent-base/<commit1> (what orchestrator GitClient.bundle builds).
    const bundleWithBase = join(seedDir, 'with-base.bundle');
    await run('git', ['update-ref', `refs/code-agent-base/${commit1}`, commit1], { cwd: repoDir, env: gitEnv });
    await run('git', ['bundle', 'create', bundleWithBase, 'refs/heads/main', `refs/code-agent-base/${commit1}`], {
      cwd: repoDir,
      env: gitEnv,
    });
    const bundleWithBaseBytes = await readFile(bundleWithBase);

    // Bundle 2: only refs/heads/main (missing commit1) -> must fail with workspace_base_commit_missing.
    const bundleWithoutBase = join(seedDir, 'without-base.bundle');
    await run('git', ['bundle', 'create', bundleWithoutBase, 'refs/heads/main'], { cwd: repoDir, env: gitEnv });
    const bundleWithoutBaseBytes = await readFile(bundleWithoutBase);

    const server = createServer((req, res) => {
      if (req.url === '/bundle-with-base') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(bundleWithBaseBytes);
        return;
      }
      if (req.url === '/bundle-without-base') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(bundleWithoutBaseBytes);
        return;
      }
      if (req.url === '/snapshot') {
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(packed.archive);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const url = (p: string) => `http://127.0.0.1:${port}${p}`;

    try {
      // Missing baseCommit in bundle -> explicit workspace_base_commit_missing error.
      await assert.rejects(
        prepare({
          workspaceKey: 'privmissing',
          repo: 'org/priv-missing',
          baseBranch: 'main',
          taskId: 'miss01',
          bundleUrl: url('/bundle-without-base'),
          snapshotUrl: url('/snapshot'),
          runKey: 'rk',
        }),
        err => isWorkspaceError(err, 'workspace_base_commit_missing'),
      );

      // Bundle with refs/code-agent-base/<commit1> -> checks out commit1 and applies diff cleanly!
      const prepared = await prepare({
        workspaceKey: 'privok',
        repo: 'org/priv-ok',
        baseBranch: 'main',
        taskId: 'ok01',
        bundleUrl: url('/bundle-with-base'),
        snapshotUrl: url('/snapshot'),
        runKey: 'rk',
      });
      assert.equal(prepared.sha, commit1, 'Prepared.sha must reflect restored baseCommit');
      assert.equal(await readFile(join(prepared.path, 'app.txt'), 'utf8'), 'line1: agent-edit-on-v1\n');
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    }
  } finally {
    await rm(seedDir, { recursive: true, force: true });
  }
});

