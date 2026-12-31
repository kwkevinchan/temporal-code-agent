import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { ApplicationFailure } from '@temporalio/activity';
import { isWorkspaceError, isWorkspaceLostError } from '@temporal-code-agent/core/workspaceTypes';
import { createSandboxActivities } from './activities';
import { extractSessionId } from './opencode';
import { buildOpenCodeConfig, OpenCodeRunner } from './openCodeRunner';
import { buildStsBashPermissions } from './softGuard';
import { exportOpenCodeSession, importOpenCodeSession } from './opencodeSession';
import { packWorkspaceSnapshot, restoreWorkspaceSnapshot, unpackWorkspaceSnapshot } from './snapshot';
import { writePatchFile } from './workspace';

const run = promisify(execFile);

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};

test('git workspace snapshot packs diff + untracked + binary + OpenCode session, skips .gitignore/sidecars, and restores to a different path', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'snap-pod-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'snap-pod-b-'));
  try {
    // Seed identical base commit in dirA and dirB (simulating another pod checking out the base commit).
    for (const dir of [dirA, dirB]) {
      await run('git', ['init', '-q', '-b', 'main'], { cwd: dir, env: GIT_ENV });
      await writeFile(join(dir, '.gitignore'), 'ignored.log\nbuild/\n');
      await writeFile(join(dir, 'README.md'), 'hello base\n');
      await run('git', ['add', '-A'], { cwd: dir, env: GIT_ENV });
      await run('git', ['commit', '-q', '-m', 'base'], { cwd: dir, env: GIT_ENV });
    }

    // Mutate dirA: modify tracked file, add untracked file, add binary file, add ignored files + sidecars.
    await writeFile(join(dirA, 'README.md'), 'hello updated\n');
    await writeFile(join(dirA, 'notes.txt'), 'untracked note\n');
    const binData = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x42]);
    await writeFile(join(dirA, 'asset.bin'), binData);
    await writeFile(join(dirA, 'ignored.log'), 'secret build log\n');
    await mkdir(join(dirA, 'build'), { recursive: true });
    await writeFile(join(dirA, 'build', 'out.js'), 'compiled\n');
    await mkdir(join(dirA, '.code-agent'), { recursive: true });
    await writeFile(join(dirA, '.code-agent', 'question.md'), 'need human?\n');
    await writeFile(join(dirA, '.code-agent', 'memory.md'), 'candidate memory\n');

    const exportedJson = JSON.stringify({ info: { id: 'ses_cross_pod_1' }, messages: [{ role: 'user', text: 'hi' }] });
    let importedJsonSeen = '';
    const packed = await packWorkspaceSnapshot({
      workdir: dirA,
      sessionId: 'ses_cross_pod_1',
      repo: 'org/service',
      baseBranch: 'main',
      exportSession: async sid => {
        assert.equal(sid, 'ses_cross_pod_1');
        return exportedJson;
      },
    });

    assert.equal(packed.envelope.kind, 'git');
    assert.ok(packed.envelope.baseCommit);
    assert.ok(packed.envelope.diffBase64);
    assert.equal(packed.envelope.opencodeSession?.sessionId, 'ses_cross_pod_1');

    // Enforce snapshot_too_large when archive exceeds maxBytes.
    await assert.rejects(
      packWorkspaceSnapshot({
        workdir: dirA,
        maxBytes: 10,
      }),
      err => isWorkspaceError(err, 'snapshot_too_large'),
    );

    // Restore onto a completely different filesystem path (dirB).
    const restored = await restoreWorkspaceSnapshot({
      workdir: dirB,
      archive: packed.archive,
      importSession: async json => {
        importedJsonSeen = json;
        return 'ses_cross_pod_1';
      },
    });
    assert.equal(restored.kind, 'git');
    assert.equal(restored.appliedDiff, true);
    assert.equal(restored.opencodeSessionId, 'ses_cross_pod_1');
    assert.equal(importedJsonSeen, exportedJson);

    assert.equal(await readFile(join(dirB, 'README.md'), 'utf8'), 'hello updated\n');
    assert.equal(await readFile(join(dirB, 'notes.txt'), 'utf8'), 'untracked note\n');
    assert.deepEqual(await readFile(join(dirB, 'asset.bin')), binData);
    await assert.rejects(stat(join(dirB, 'ignored.log')));
    await assert.rejects(stat(join(dirB, 'build', 'out.js')));
    await assert.rejects(stat(join(dirB, '.code-agent', 'question.md')));
    await assert.rejects(stat(join(dirB, '.code-agent', 'memory.md')));
  } finally {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test('scratch workspace snapshot skips .gitignore, node_modules, symlinks, and blocks path traversal on restore', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'scratch-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'scratch-b-'));
  const outsideFile = join(tmpdir(), `scratch-outside-${Date.now()}.txt`);
  try {
    await writeFile(outsideFile, 'do-not-leak\n');
    await writeFile(join(dirA, '.gitignore'), '*.tmp\ncache/\n');
    await writeFile(join(dirA, 'plan.md'), '# plan\n');
    await mkdir(join(dirA, 'sub'), { recursive: true });
    await writeFile(join(dirA, 'sub', 'data.json'), '{"ok":true}\n');
    await writeFile(join(dirA, 'skip.tmp'), 'ignored\n');
    await mkdir(join(dirA, 'cache'), { recursive: true });
    await writeFile(join(dirA, 'cache', 'x.bin'), 'ignored\n');
    await mkdir(join(dirA, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(dirA, 'node_modules', 'pkg', 'index.js'), 'ignored\n');
    await symlink(outsideFile, join(dirA, 'leak-link.txt'));

    const packed = await packWorkspaceSnapshot({ workdir: dirA });
    assert.equal(packed.envelope.kind, 'scratch');
    const paths = (packed.envelope.files ?? []).map(f => f.path).sort();
    assert.deepEqual(paths, ['.gitignore', 'plan.md', 'sub/data.json']);

    const restored = await restoreWorkspaceSnapshot({ workdir: dirB, archive: packed.archive });
    assert.equal(restored.kind, 'scratch');
    assert.equal(restored.restoredFiles, 3);
    assert.equal(await readFile(join(dirB, 'plan.md'), 'utf8'), '# plan\n');
    assert.equal(await readFile(join(dirB, 'sub', 'data.json'), 'utf8'), '{"ok":true}\n');
    await assert.rejects(stat(join(dirB, 'leak-link.txt')));

    // Crafted snapshot with traversal path must be rejected on restore.
    const malicious = gzipSync(
      Buffer.from(
        JSON.stringify({
          version: 1,
          kind: 'scratch',
          files: [{ path: '../escape.txt', mode: 0o644, contentBase64: Buffer.from('bad').toString('base64') }],
          createdAt: Date.now(),
        }),
      ),
    );
    await assert.rejects(restoreWorkspaceSnapshot({ workdir: dirB, archive: malicious }), /escapes workspace/);
  } finally {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
    await rm(outsideFile, { force: true });
  }
});

test('OpenCode session export/import and runner resumption use -s <sessionId> and never --continue', async () => {
  const seenCalls: Array<{ command: string; args: string[] }> = [];
  const fakeExport = JSON.stringify({ info: { id: 'ses_abc123' }, messages: [] });

  const exported = await exportOpenCodeSession('ses_abc123', {
    execProc: async opts => {
      seenCalls.push({ command: opts.command, args: opts.args });
      assert.equal(opts.stdoutViaFile, true, 'a pipe can cut a large export short');
      return { code: 0, signal: null, stdout: fakeExport, stderr: '', timedOut: false, aborted: false };
    },
  });
  assert.equal(exported, fakeExport);
  assert.deepEqual(seenCalls[0], { command: 'opencode', args: ['export', 'ses_abc123'] });

  const importedId = await importOpenCodeSession(exported, {
    execProc: async opts => {
      seenCalls.push({ command: opts.command, args: opts.args });
      assert.equal(opts.args[0], 'import');
      const written = await readFile(opts.args[1], 'utf8');
      assert.equal(written, fakeExport);
      return {
        code: 0,
        signal: null,
        stdout: 'Imported session: ses_abc123\n',
        stderr: '',
        timedOut: false,
        aborted: false,
      };
    },
  });
  assert.equal(importedId, 'ses_abc123');

  // Verify OpenCodeRunner passes `-s <sessionId>` (never `--continue`) and extracts sessionID from output.
  const runnerArgs: string[][] = [];
  const runner = new OpenCodeRunner(async opts => {
    runnerArgs.push(opts.args);
    return {
      code: 0,
      signal: null,
      stdout:
        '{"type":"text","sessionID":"ses_abc123","part":{"text":"Restored codeword ok"}}\n',
      stderr: '',
      timedOut: false,
      aborted: false,
    };
  });
  const res = await runner.run({
    workdir: '/tmp/pod-b/other-path',
    spec: 'what was the codeword?',
    role: 'researcher',
    llmBaseUrl: 'http://orchestrator:8080/v1',
    runKey: 'rk-test',
    sessionId: 'ses_abc123',
    maxSeconds: 60,
  });
  assert.equal(res.sessionId, 'ses_abc123');
  assert.equal(extractSessionId('{"type":"text","sessionID":"ses_xyz"}\n'), 'ses_xyz');
  assert.ok(runnerArgs[0].includes('-s'));
  assert.equal(runnerArgs[0][runnerArgs[0].indexOf('-s') + 1], 'ses_abc123');
  assert.equal(runnerArgs[0].includes('--continue'), false);
});

test('STS bash soft guard supports SANDBOX_BASH_EXTRA_ALLOW while keeping deny patterns overriding', () => {
  const config = buildOpenCodeConfig(
    {
      role: 'coder',
      llmBaseUrl: 'http://orchestrator:8080/v1',
      runKey: 'rk-test',
    },
    { extraBashAllow: ['bazel test *'] },
  );
  const bash = config.permission.bash as Record<string, string>;
  assert.equal(bash['*'], 'deny');
  assert.equal(bash['bazel test *'], 'allow');
  assert.equal(bash['*../*'], 'deny');
  assert.equal(bash['*/workspace/*'], 'deny');
  // Verify deny keys appear after allow keys for OpenCode last-match-wins semantics.
  const keys = Object.keys(bash);
  assert.ok(keys.indexOf('bazel test *') < keys.indexOf('*../*'));
  assert.ok(keys.indexOf('npm *') < keys.indexOf('*/workspace/*'));
});

test('sandbox activities throw non-retryable workspace_lost when worktree disappears and upload snapshots via snapshotWorkspace', async () => {
  const workRoot = mkdtempSync(join(tmpdir(), 'sb-act-'));
  const lockDir = join(workRoot, 'locks');
  await mkdir(lockDir, { recursive: true });
  const scratchDir = join(workRoot, 'scratch-worktree');
  await mkdir(scratchDir, { recursive: true });
  await writeFile(join(scratchDir, 'hello.txt'), 'world\n');

  let uploadedArchive: Buffer | undefined;
  let uploadedLeaseHeader = '';
  let statusOverride = 201;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    uploadedArchive = Buffer.concat(chunks);
    uploadedLeaseHeader = String(req.headers['x-workspace-lease-id'] ?? '');
    if (statusOverride === 413) {
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'snapshot_too_large', message: 'too big' } }));
      return;
    }
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: `patch-${'a'.repeat(32)}`, bytes: uploadedArchive.byteLength, sha256: 'b'.repeat(64) }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };

  try {
    const ac = new AbortController();
    const activities = createSandboxActivities({
      getContext: () => ({ heartbeat() {}, cancellationSignal: ac.signal }),
      lockFilePath: key => join(lockDir, `${key}.lock`),
      exportSession: async sid => JSON.stringify({ info: { id: sid }, messages: [] }),
    });

    // Missing worktree -> non-retryable workspace_lost.
    await assert.rejects(
      activities.runAgent({
        workspaceKey: 'k',
        role: 'researcher',
        path: join(workRoot, 'does-not-exist'),
        spec: 'check',
        llmBaseUrl: `http://127.0.0.1:${port}/v1`,
        runKey: 'rk',
        maxSeconds: 30,
      }),
      err => err instanceof ApplicationFailure && err.nonRetryable && isWorkspaceLostError(err),
    );

    // snapshotWorkspace packs + uploads gzip archive with lease header.
    const snap = await activities.snapshotWorkspace({
      workspaceKey: 'k',
      workspaceId: `ws-${'1'.repeat(32)}`,
      leaseId: `lease-${'2'.repeat(32)}`,
      path: scratchDir,
      snapshotUploadUrl: `http://127.0.0.1:${port}/workspaces/ws-${'1'.repeat(32)}/snapshots`,
      runKey: 'rk',
      sessionId: 'ses_live_1',
    });
    assert.equal(snap.kind, 'scratch');
    assert.equal(snap.opencodeSessionId, 'ses_live_1');
    assert.equal(uploadedLeaseHeader, `lease-${'2'.repeat(32)}`);
    assert.ok(uploadedArchive);
    const decoded = unpackWorkspaceSnapshot(uploadedArchive!);
    assert.equal(decoded.files?.[0]?.path, 'hello.txt');

    // 413 from proxy maps to non-retryable snapshot_too_large.
    statusOverride = 413;
    await assert.rejects(
      activities.snapshotWorkspace({
        workspaceKey: 'k',
        workspaceId: `ws-${'1'.repeat(32)}`,
        leaseId: `lease-${'2'.repeat(32)}`,
        path: scratchDir,
        snapshotUploadUrl: `http://127.0.0.1:${port}/workspaces/ws-${'1'.repeat(32)}/snapshots`,
        runKey: 'rk',
      }),
      err => err instanceof ApplicationFailure && err.nonRetryable && err.type === 'snapshot_too_large',
    );
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    await rm(workRoot, { recursive: true, force: true });
  }
});

test('restoreWorkspaceSnapshot checks out baseCommit when base branch moves forward and fails with workspace_base_commit_missing when unavailable', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'snap-base-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'snap-base-b-'));
  try {
    await run('git', ['init', '-q', '-b', 'main'], { cwd: dirA, env: GIT_ENV });
    await writeFile(join(dirA, 'service.ts'), 'export const port = 3000;\n');
    await run('git', ['add', '-A'], { cwd: dirA, env: GIT_ENV });
    await run('git', ['commit', '-q', '-m', 'commit 1'], { cwd: dirA, env: GIT_ENV });
    const commit1 = (await run('git', ['rev-parse', 'HEAD'], { cwd: dirA, env: GIT_ENV })).stdout.trim();

    // Clone to dirB and advance main to commit 2 modifying the exact same line so naive `git apply` on commit 2 fails.
    await run('git', ['clone', '-q', dirA, dirB], { env: GIT_ENV });
    await writeFile(join(dirB, 'service.ts'), 'export const port = 9000;\n');
    await run('git', ['add', '-A'], { cwd: dirB, env: GIT_ENV });
    await run('git', ['commit', '-q', '-m', 'commit 2 upstream'], { cwd: dirB, env: GIT_ENV });
    const commit2 = (await run('git', ['rev-parse', 'HEAD'], { cwd: dirB, env: GIT_ENV })).stdout.trim();
    assert.notEqual(commit1, commit2);

    // Edit same line in dirA on top of commit1 and pack snapshot.
    await writeFile(join(dirA, 'service.ts'), 'export const port = 4000;\n');
    const packed = await packWorkspaceSnapshot({ workdir: dirA, repo: 'org/svc', baseBranch: 'main' });
    assert.equal(packed.envelope.baseCommit, commit1);

    // Restore onto dirB (currently at commit2): must check out commit1 and apply cleanly!
    const restored = await restoreWorkspaceSnapshot({ workdir: dirB, archive: packed.archive });
    assert.equal(restored.appliedDiff, true);
    assert.equal(restored.baseCommit, commit1);
    const headAfter = (await run('git', ['rev-parse', 'HEAD'], { cwd: dirB, env: GIT_ENV })).stdout.trim();
    assert.equal(headAfter, commit1);
    assert.equal(await readFile(join(dirB, 'service.ts'), 'utf8'), 'export const port = 4000;\n');

    // Snapshot referencing a nonexistent commit must fail explicitly with workspace_base_commit_missing.
    const missingArchive = gzipSync(
      Buffer.from(
        JSON.stringify({
          version: 1,
          kind: 'git',
          baseCommit: 'f'.repeat(40),
          diffBase64: packed.envelope.diffBase64,
          createdAt: Date.now(),
        }),
      ),
    );
    await assert.rejects(
      restoreWorkspaceSnapshot({ workdir: dirB, archive: missingArchive }),
      err => isWorkspaceError(err, 'workspace_base_commit_missing'),
    );
  } finally {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test('packWorkspaceSnapshot captures same-second same-size edits by preserving git index mtime', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'snap-racy-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'snap-racy-b-'));
  try {
    const original = 'export const port = 3000;\n';
    const modified = 'export const port = 4000;\n';
    assert.equal(Buffer.byteLength(original), 26);
    assert.equal(Buffer.byteLength(modified), 26);

    await run('git', ['init', '-q', '-b', 'main'], { cwd: dirA, env: GIT_ENV });
    await run('git', ['config', 'core.trustctime', 'false'], { cwd: dirA, env: GIT_ENV });
    await writeFile(join(dirA, 'service.ts'), original);
    await run('git', ['add', '-A'], { cwd: dirA, env: GIT_ENV });
    await run('git', ['commit', '-q', '-m', 'initial'], { cwd: dirA, env: GIT_ENV });
    await run('git', ['clone', '-q', dirA, dirB], { env: GIT_ENV });

    // Pin both file and .git/index to the same fixed past timestamp so git relies on racy-git detection.
    const fixed = new Date('2025-01-01T00:00:00.000Z');
    await utimes(join(dirA, 'service.ts'), fixed, fixed);
    await run('git', ['update-index', '--refresh'], { cwd: dirA, env: GIT_ENV });
    await utimes(join(dirA, '.git', 'index'), fixed, fixed);

    // Overwrite in place with exact same byte length and keep the exact same timestamp.
    await writeFile(join(dirA, 'service.ts'), modified);
    await utimes(join(dirA, 'service.ts'), fixed, fixed);

    const packed = await packWorkspaceSnapshot({ workdir: dirA, repo: 'org/svc', baseBranch: 'main' });
    assert.ok(
      packed.envelope.diffBase64 && packed.envelope.diffBase64.length > 0,
      'expected non-empty diffBase64 for same-second same-size edit',
    );

    const restored = await restoreWorkspaceSnapshot({ workdir: dirB, archive: packed.archive });
    assert.equal(restored.appliedDiff, true);
    assert.equal(await readFile(join(dirB, 'service.ts'), 'utf8'), modified);
  } finally {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test('STS bash permission rules allow quoted regexes and "async "/"func " while denying nc/curl/wget/ssh/scp including subshells, tabs, and newlines', () => {
  const rules = buildStsBashPermissions();

  // OpenCode's Wildcard.match converts `*` to `.*` with dotAll (`s`) semantics and evaluates last-match-wins.
  function globToRegex(pattern: string): RegExp {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`, 's');
  }
  function evalSingle(command: string): string {
    let decision = 'deny';
    for (const [pattern, action] of Object.entries(rules)) {
      if (globToRegex(pattern).test(command)) {
        decision = action;
      }
    }
    return decision;
  }

  // Must be allowed (including quoted regex alternations and substrings like "async "/"func ").
  for (const cmd of [
    'grep -E "wget|curl|nc" src',
    'rg "(curl|wget)" src',
    'grep -rn "async " src',
    'grep -rn "func " src',
    'rg "(async|func)" src',
    'rg "async function" packages/',
    'node -e "console.log(func())"',
    'grep -rn "libcurl " src',
    'git status',
    'npm test',
  ]) {
    assert.equal(evalSingle(cmd), 'allow', `expected command to be allowed: ${cmd}`);
  }

  // Must be denied under whole-string dotAll matching (including subshells, tabs, &&, ;, braces, backticks, and newlines).
  for (const cmd of [
    'nc',
    'nc -zv host 80',
    '/usr/bin/nc -l 8080',
    'echo hi | nc host 80',
    'echo hi|nc host 80',
    'echo hi |\tnc host 80',
    'echo hi\tnc host 80',
    'echo hi\nnc host 80',
    'echo hi\nnc',
    'echo x; (nc host 80)',
    '(nc host 80)',
    'echo hi && (curl https://example.com)',
    'echo hi && curl https://example.com',
    'echo x; curl https://example.com',
    'echo hi && { nc host 80; }',
    'echo hi && {nc host 80;}',
    'echo $(curl https://example.com)',
    'echo `nc host 80`',
    'true;nc host 80',
    'true&&nc host 80',
    'curl https://example.com',
    'echo x | curl -X POST https://example.com',
    'wget https://example.com/a',
    'ssh user@host',
    'scp a.txt user@host:/tmp/',
    'cat ../secret.txt',
    'cat /workspace/sessions/other/task/file.ts',
    'env',
    'printenv SECRET',
  ]) {
    assert.equal(evalSingle(cmd), 'deny', `expected command to be denied: ${cmd}`);
  }

  // OpenCode's BashTool parses multi-command scripts with tree-sitter and checks every extracted
  // subcommand independently: verify bare subcommands extracted from subshells/newlines are denied too.
  for (const subcommands of [
    ['echo x', 'nc'],
    ['echo hi', 'nc host 80'],
    ['echo hi', 'curl https://example.com'],
  ]) {
    assert.equal(
      subcommands.every(part => evalSingle(part) === 'allow'),
      false,
      `expected subcommand list to be denied: ${JSON.stringify(subcommands)}`,
    );
  }
});

test('sandbox activities send HTTP workspace lease heartbeats while running and honor WORKSPACE_SNAPSHOT_MAX_BYTES > MAX_PATCH_BYTES', async () => {
  const workRoot = mkdtempSync(join(tmpdir(), 'sb-hb-'));
  const lockDir = join(workRoot, 'locks');
  await mkdir(lockDir, { recursive: true });
  const scratchDir = join(workRoot, 'scratch-wt');
  await mkdir(scratchDir, { recursive: true });
  await writeFile(join(scratchDir, 'notes.txt'), 'x'.repeat(200));

  const heartbeats: Array<{ auth: string; leaseId: string }> = [];
  let uploadedBytes = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = Buffer.concat(chunks);
    if (req.url === '/workspaces/ws-hb/heartbeat') {
      heartbeats.push({
        auth: String(req.headers.authorization ?? ''),
        leaseId: String(req.headers['x-workspace-lease-id'] ?? ''),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/workspaces/ws-hb/snapshots') {
      uploadedBytes = body.byteLength;
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: `patch-${'c'.repeat(32)}`, bytes: body.byteLength, sha256: 'd'.repeat(64) }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };

  const prevMaxPatch = process.env.MAX_PATCH_BYTES;
  const prevSnapMax = process.env.WORKSPACE_SNAPSHOT_MAX_BYTES;
  try {
    const ac = new AbortController();
    const activities = createSandboxActivities({
      getContext: () => ({ heartbeat() {}, cancellationSignal: ac.signal }),
      lockFilePath: key => join(lockDir, `${key}.lock`),
      runner: {
        name: 'fake-runner',
        async run() {
          await new Promise(resolve => setTimeout(resolve, 260));
          return { summary: 'done', bashLog: [], sessionId: 'ses_hb_1' };
        },
      },
    });

    await activities.runAgent({
      workspaceKey: 'hb',
      role: 'researcher',
      path: scratchDir,
      spec: 'slow task',
      llmBaseUrl: `http://127.0.0.1:${port}/v1`,
      runKey: 'rk-hb',
      maxSeconds: 30,
      workspaceLease: {
        heartbeatUrl: `http://127.0.0.1:${port}/workspaces/ws-hb/heartbeat`,
        leaseId: `lease-${'9'.repeat(32)}`,
        runKey: 'rk-hb',
        intervalMs: 60,
      },
    });

    assert.ok(heartbeats.length >= 2, `expected >= 2 HTTP lease heartbeats during runAgent, got ${heartbeats.length}`);
    assert.equal(heartbeats[0]?.auth, 'Bearer rk-hb');
    assert.equal(heartbeats[0]?.leaseId, `lease-${'9'.repeat(32)}`);

    const countAfterFinish = heartbeats.length;
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(heartbeats.length, countAfterFinish, 'lease heartbeat timer must stop after activity finishes');

    // Sandbox snapshotWorkspace honors WORKSPACE_SNAPSHOT_MAX_BYTES even when larger than MAX_PATCH_BYTES.
    process.env.MAX_PATCH_BYTES = '40';
    process.env.WORKSPACE_SNAPSHOT_MAX_BYTES = '4096';
    const snap = await activities.snapshotWorkspace({
      workspaceKey: 'hb',
      workspaceId: 'ws-hb',
      leaseId: `lease-${'9'.repeat(32)}`,
      path: scratchDir,
      snapshotUploadUrl: `http://127.0.0.1:${port}/workspaces/ws-hb/snapshots`,
      runKey: 'rk-hb',
    });
    assert.equal(snap.kind, 'scratch');
    assert.ok(uploadedBytes > 40, `expected gzip snapshot > 40 bytes (MAX_PATCH_BYTES), got ${uploadedBytes}`);
  } finally {
    if (prevMaxPatch === undefined) delete process.env.MAX_PATCH_BYTES;
    else process.env.MAX_PATCH_BYTES = prevMaxPatch;
    if (prevSnapMax === undefined) delete process.env.WORKSPACE_SNAPSHOT_MAX_BYTES;
    else process.env.WORKSPACE_SNAPSHOT_MAX_BYTES = prevSnapMax;
    await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    await rm(workRoot, { recursive: true, force: true });
  }
});


test('a snapshot after a push keeps no diff, unless something changed after the push', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-pushed-'));
  try {
    const git = (...args: string[]) => run('git', args, { cwd: dir, env: GIT_ENV });
    await git('init', '--quiet', '-b', 'main');
    await writeFile(join(dir, 'app.txt'), 'one\n');
    await git('add', '-A');
    await git('commit', '--quiet', '-m', 'init');
    await writeFile(join(dir, 'app.txt'), 'two\n');
    await writeFile(join(dir, 'new.txt'), 'new\n');
    const patch = await writePatchFile(dir, `${dir}.patch`);

    const pushed = await packWorkspaceSnapshot({ workdir: dir, pushedPatchSha256: patch!.sha256 });
    assert.equal(pushed.envelope.diffBase64, undefined);
    assert.equal(pushed.envelope.baseCommit, undefined);

    await writeFile(join(dir, 'later.txt'), 'later\n');
    const changed = await packWorkspaceSnapshot({ workdir: dir, pushedPatchSha256: patch!.sha256 });
    assert.match(Buffer.from(changed.envelope.diffBase64!, 'base64').toString(), /later\.txt[\s\S]*new\.txt/);
    assert.ok(changed.envelope.baseCommit);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(`${dir}.patch`, { force: true });
  }
});
