import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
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
import { exportOpenCodeSession, importOpenCodeSession } from './opencodeSession';
import { packWorkspaceSnapshot, restoreWorkspaceSnapshot, unpackWorkspaceSnapshot } from './snapshot';

const run = promisify(execFile);

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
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
      return { code: 0, signal: null, stdout: fakeExport, stderr: '', timedOut: false, aborted: false };
    },
  });
  assert.equal(exported, fakeExport);
  assert.deepEqual(seenCalls[0], { command: 'opencode', args: ['session', 'export', 'ses_abc123'] });

  const importedId = await importOpenCodeSession(exported, {
    execProc: async opts => {
      seenCalls.push({ command: opts.command, args: opts.args });
      assert.equal(opts.args[0], 'session');
      assert.equal(opts.args[1], 'import');
      const written = await readFile(opts.args[2], 'utf8');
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
