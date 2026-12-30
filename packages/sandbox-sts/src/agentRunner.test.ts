import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { access, constants, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ApplicationFailure } from '@temporalio/activity';
import type { AgentRunInput, AgentRunner } from '@temporal-code-agent/core/agentRunner';
import { createSandboxActivities } from './activities';
import { createAgentRunner, OpenCodeRunner } from './openCodeRunner';
import { withLock } from './fileLock';

function initTempGitRepo(root: string, workspaceKey: string, taskId: string): string {
  const workdir = join(root, 'sessions', workspaceKey, taskId);
  execFileSync('mkdir', ['-p', workdir]);
  execFileSync('git', ['init', '-q'], { cwd: workdir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workdir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workdir });
  execFileSync('sh', ['-c', 'echo hello > README.md'], { cwd: workdir });
  execFileSync('git', ['add', 'README.md'], { cwd: workdir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: workdir });
  return workdir;
}

test('createAgentRunner returns OpenCodeRunner by default and rejects unknown runners', () => {
  assert.ok(createAgentRunner('opencode') instanceof OpenCodeRunner);
  assert.ok(createAgentRunner('') instanceof OpenCodeRunner);
  assert.throws(() => createAgentRunner('unknown-agent'), /Unsupported AGENT_RUNNER/);
});

test('runAgent enforces read-only chmod, restores permissions in finally, and sends heartbeats using a fake AgentRunner', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-runner-ro-'));
  try {
    const workdir = initTempGitRepo(root, 'ws-ro', 't1');
    await mkdir(join(root, 'locks'), { recursive: true });
    const heartbeats: unknown[] = [];
    const seenInputs: AgentRunInput[] = [];
    let writeFailedAsReadOnly = false;

    const fakeRunner: AgentRunner = {
      name: 'fake',
      async run(input) {
        seenInputs.push(input);
        // Inside a researcher run, the worktree must be read-only.
        try {
          await writeFile(join(input.workdir, 'forbidden.txt'), 'nope');
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'EACCES' || code === 'EPERM') {
            writeFailedAsReadOnly = true;
          }
        }
        await new Promise(resolve => setTimeout(resolve, 40));
        return {
          summary: 'Read-only findings',
          bashLog: [],
        };
      },
    };

    const controller = new AbortController();
    const acts = createSandboxActivities({
      runner: fakeRunner,
      heartbeatMs: 15,
      lockFilePath: key => join(root, 'locks', `${key}.lock`),
      getContext: () => ({
        heartbeat: details => heartbeats.push(details),
        cancellationSignal: controller.signal,
      }),
    });

    const result = await acts.runAgent({
      workspaceKey: 'ws-ro',
      role: 'researcher',
      path: workdir,
      spec: 'Explain README',
      llmBaseUrl: 'http://orchestrator:8080/v1',
      runKey: 'rk-1',
      maxSeconds: 60,
    });

    assert.equal(result.summary, 'Read-only findings');
    assert.deepEqual(result.artifacts, []);
    assert.equal(seenInputs.length, 1);
    assert.equal(seenInputs[0].role, 'researcher');
    assert.equal(seenInputs[0].workdir, workdir);
    assert.equal(writeFailedAsReadOnly, true, 'researcher worktree must be read-only during run');
    assert.equal(heartbeats[0], 'queued');
    assert.ok(heartbeats.includes('running'), `expected periodic running heartbeat, got ${JSON.stringify(heartbeats)}`);

    // Permissions must be restored to writable in finally.
    await access(workdir, constants.W_OK);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runAgent serializes same-workspaceKey runs with flock using a fake AgentRunner', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-runner-flock-'));
  try {
    const dir1 = initTempGitRepo(root, 'shared-key', 't1');
    const dir2 = initTempGitRepo(root, 'shared-key', 't2');
    await mkdir(join(root, 'locks'), { recursive: true });

    const timeline: string[] = [];
    const fakeRunner: AgentRunner = {
      name: 'fake',
      async run(input) {
        const tag = input.spec;
        timeline.push(`start:${tag}`);
        await new Promise(resolve => setTimeout(resolve, 60));
        timeline.push(`end:${tag}`);
        return { summary: `done ${tag}`, bashLog: [`$ echo ${tag} -> exit 0`] };
      },
    };

    const acts = createSandboxActivities({
      runner: fakeRunner,
      heartbeatMs: 500,
      lockFilePath: key => join(root, 'locks', `${key}.lock`),
      getContext: () => ({
        heartbeat: () => {},
        cancellationSignal: new AbortController().signal,
      }),
    });

    const [r1, r2] = await Promise.all([
      acts.runAgent({
        workspaceKey: 'shared-key',
        role: 'coder',
        path: dir1,
        spec: 'first',
        llmBaseUrl: 'http://orchestrator:8080/v1',
        runKey: 'rk-1',
        maxSeconds: 60,
      }),
      acts.runAgent({
        workspaceKey: 'shared-key',
        role: 'coder',
        path: dir2,
        spec: 'second',
        llmBaseUrl: 'http://orchestrator:8080/v1',
        runKey: 'rk-2',
        maxSeconds: 60,
      }),
    ]);

    assert.equal(r1.summary, 'done first');
    assert.equal(r2.summary, 'done second');
    assert.deepEqual(r1.artifacts, [{ name: 'bash', description: '$ echo first -> exit 0' }]);
    // Second run must not start until first finishes (non-overlapping).
    assert.ok(
      (timeline[0] === 'start:first' && timeline[1] === 'end:first' && timeline[2] === 'start:second') ||
        (timeline[0] === 'start:second' && timeline[1] === 'end:second' && timeline[2] === 'start:first'),
      `expected serialized flock execution, got ${JSON.stringify(timeline)}`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runAgent reads .code-agent/question.md, returns it, and deletes the file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-question-'));
  try {
    const workdir = initTempGitRepo(root, 'ws-q', 't1');
    await mkdir(join(root, 'locks'), { recursive: true });
    const fakeRunner: AgentRunner = {
      name: 'fake',
      async run(input) {
        await mkdir(join(input.workdir, '.code-agent'), { recursive: true });
        await writeFile(join(input.workdir, '.code-agent', 'question.md'), 'use v2 client?\n');
        return { summary: 'asked', bashLog: [] };
      },
    };
    const acts = createSandboxActivities({
      runner: fakeRunner,
      heartbeatMs: 500,
      lockFilePath: key => join(root, 'locks', `${key}.lock`),
      getContext: () => ({
        heartbeat: () => {},
        cancellationSignal: new AbortController().signal,
      }),
    });
    const result = await acts.runAgent({
      workspaceKey: 'ws-q',
      role: 'coder',
      path: workdir,
      spec: 'change',
      llmBaseUrl: 'http://orchestrator:8080/v1',
      runKey: 'rk-1',
      maxSeconds: 60,
    });
    assert.equal(result.question, 'use v2 client?');
    await assert.rejects(access(join(workdir, '.code-agent', 'question.md')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runAgent reads .code-agent/memory.md, returns it, and deletes the file when memory is on', async () => {
  const prev = process.env.REPO_MEMORY_ENABLED;
  process.env.REPO_MEMORY_ENABLED = 'true';
  const root = mkdtempSync(join(tmpdir(), 'agent-memory-'));
  try {
    const workdir = initTempGitRepo(root, 'ws-m', 't1');
    await mkdir(join(root, 'locks'), { recursive: true });
    const fakeRunner: AgentRunner = {
      name: 'fake',
      async run(input) {
        await mkdir(join(input.workdir, '.code-agent'), { recursive: true });
        await writeFile(join(input.workdir, '.code-agent', 'memory.md'), '- use the core logger\n');
        return { summary: 'edited', bashLog: [] };
      },
    };
    const acts = createSandboxActivities({
      runner: fakeRunner,
      heartbeatMs: 500,
      lockFilePath: key => join(root, 'locks', `${key}.lock`),
      getContext: () => ({
        heartbeat: () => {},
        cancellationSignal: new AbortController().signal,
      }),
    });
    const result = await acts.runAgent({
      workspaceKey: 'ws-m',
      role: 'coder',
      path: workdir,
      spec: 'change',
      llmBaseUrl: 'http://orchestrator:8080/v1',
      runKey: 'rk-1',
      maxSeconds: 60,
    });
    assert.equal(result.memoryCandidates, '- use the core logger');
    await assert.rejects(access(join(workdir, '.code-agent', 'memory.md')));
  } finally {
    if (prev === undefined) delete process.env.REPO_MEMORY_ENABLED;
    else process.env.REPO_MEMORY_ENABLED = prev;
    await rm(root, { recursive: true, force: true });
  }
});

test('runAgent does not return memoryCandidates when the switch is off', async () => {
  const prev = process.env.REPO_MEMORY_ENABLED;
  delete process.env.REPO_MEMORY_ENABLED;
  const root = mkdtempSync(join(tmpdir(), 'agent-memory-off-'));
  try {
    const workdir = initTempGitRepo(root, 'ws-moff', 't1');
    await mkdir(join(root, 'locks'), { recursive: true });
    const fakeRunner: AgentRunner = {
      name: 'fake',
      async run(input) {
        await mkdir(join(input.workdir, '.code-agent'), { recursive: true });
        await writeFile(join(input.workdir, '.code-agent', 'memory.md'), '- should stay\n');
        return { summary: 'edited', bashLog: [] };
      },
    };
    const acts = createSandboxActivities({
      runner: fakeRunner,
      heartbeatMs: 500,
      lockFilePath: key => join(root, 'locks', `${key}.lock`),
      getContext: () => ({
        heartbeat: () => {},
        cancellationSignal: new AbortController().signal,
      }),
    });
    const result = await acts.runAgent({
      workspaceKey: 'ws-moff',
      role: 'coder',
      path: workdir,
      spec: 'change',
      llmBaseUrl: 'http://orchestrator:8080/v1',
      runKey: 'rk-1',
      maxSeconds: 60,
    });
    assert.equal('memoryCandidates' in result, false);
    assert.equal(await readFile(join(workdir, '.code-agent', 'memory.md'), 'utf8'), '- should stay\n');
  } finally {
    if (prev === undefined) delete process.env.REPO_MEMORY_ENABLED;
    else process.env.REPO_MEMORY_ENABLED = prev;
    await rm(root, { recursive: true, force: true });
  }
});

test('withLock aborts queued waiter on cancellationSignal and releases flock cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-lock-cancel-'));
  try {
    const lockPath = join(root, 'ws.lock');
    let releaseHolder!: () => void;
    let holderAcquired!: () => void;
    const holderReady = new Promise<void>(resolve => {
      holderAcquired = resolve;
    });

    const holderPromise = withLock(lockPath, async () => {
      holderAcquired();
      await new Promise<void>(resolve => {
        releaseHolder = resolve;
      });
    });

    await holderReady;

    const controller = new AbortController();
    const waiterPromise = withLock(lockPath, async () => 'should-not-run', controller.signal);
    await new Promise(r => setTimeout(r, 40));
    controller.abort();

    await assert.rejects(waiterPromise, (err: unknown) => {
      assert.ok(err instanceof ApplicationFailure);
      assert.equal(err.type, 'SandboxShutdown');
      assert.equal(err.nonRetryable, false);
      return true;
    });

    releaseHolder();
    await holderPromise;

    // A subsequent waiter acquires the lock cleanly (no leaked holder).
    const after = await withLock(lockPath, async () => 'acquired');
    assert.equal(after, 'acquired');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runAgent ignores a question file of the checkout and a symlink that leaves the worktree', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-sidecar-'));
  try {
    const workdir = initTempGitRepo(root, 'ws-l', 't1');
    await mkdir(join(root, 'locks'), { recursive: true });
    await mkdir(join(workdir, '.code-agent'), { recursive: true });
    await writeFile(join(workdir, '.code-agent', 'question.md'), 'from the checkout\n');
    await writeFile(join(root, 'outside.md'), 'text of another file\n');
    let linkOutside = false;
    const acts = createSandboxActivities({
      runner: {
        name: 'fake',
        async run(input) {
          if (linkOutside) await symlink(join(root, 'outside.md'), join(input.workdir, '.code-agent', 'question.md'));
          return { summary: 'done', bashLog: [] };
        },
      },
      heartbeatMs: 500,
      lockFilePath: key => join(root, 'locks', `${key}.lock`),
      getContext: () => ({ heartbeat: () => {}, cancellationSignal: new AbortController().signal }),
    });
    const input = {
      workspaceKey: 'ws-l',
      role: 'coder' as const,
      path: workdir,
      spec: 'change',
      llmBaseUrl: 'http://orchestrator:8080/v1',
      runKey: 'rk-1',
      maxSeconds: 60,
    };
    assert.equal((await acts.runAgent(input)).question, undefined);
    await mkdir(join(workdir, '.code-agent', 'question.md', 'inner'), { recursive: true });
    assert.equal((await acts.runAgent(input)).question, undefined);
    linkOutside = true;
    assert.equal((await acts.runAgent(input)).question, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
