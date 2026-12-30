import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSandboxActivities } from './activities';
import { OpenCodeRunner } from './openCodeRunner';
import { openCodeEnv } from './opencodeSession';
import { hasHeldConfig, holdProjectConfig } from './projectConfig';

const FILES = ['.opencode/plugin/p.js', 'opencode.json', 'opencode.jsonc'];

async function repository(): Promise<string> {
  const workdir = join(await mkdtemp(join(tmpdir(), 'project-config-')), 'task');
  await mkdir(join(workdir, '.opencode', 'plugin'), { recursive: true });
  for (const file of FILES) await writeFile(join(workdir, file), `${file}\n`);
  execFileSync('git', ['init', '-q'], { cwd: workdir });
  execFileSync('git', ['add', '-A'], { cwd: workdir });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'base'], { cwd: workdir });
  return workdir;
}

const present = (workdir: string) => FILES.filter(file => existsSync(join(workdir, file)));

/** Runs OpenCode without the process and records which project files it could see. */
async function seenByRun(workdir: string, role: 'researcher' | 'coder'): Promise<string[]> {
  let seen: string[] = [];
  const runner = new OpenCodeRunner(async () => {
    seen = present(workdir);
    const stdout = JSON.stringify({ type: 'text', part: { type: 'text', text: 'Done.' } });
    return { code: 0, signal: null, stdout, stderr: '', timedOut: false, aborted: false };
  });
  await runner.run({ workdir, spec: 'x', role, llmBaseUrl: 'http://127.0.0.1:1/v1', runKey: 'rk-test-key-value', maxSeconds: 5 });
  return seen;
}

test('OpenCode processes do not read project configuration from the work directory', () => {
  assert.equal(openCodeEnv().OPENCODE_DISABLE_PROJECT_CONFIG, '1');
});

test('a researcher run holds the project configuration aside, and a coder run leaves it', async () => {
  const workdir = await repository();
  assert.deepEqual(await seenByRun(workdir, 'researcher'), []);
  assert.deepEqual(present(workdir), FILES);
  assert.equal(await readFile(join(workdir, FILES[0]), 'utf8'), `${FILES[0]}\n`);
  assert.equal(await hasHeldConfig(workdir), false);
  assert.deepEqual(await seenByRun(workdir, 'coder'), FILES);
});

test('a step puts back what a cut-off read-only run left aside', async () => {
  const workdir = await repository();
  await holdProjectConfig(workdir);
  assert.deepEqual(present(workdir), []);
  let seen: string[] = [];
  const activities = createSandboxActivities({
    lockFilePath: () => join(workdir, '..', 'lock'),
    getContext: () => ({ heartbeat: () => {}, cancellationSignal: new AbortController().signal }),
    runner: {
      name: 'fake',
      run: async () => {
        seen = present(workdir);
        return { summary: 'done', bashLog: [] };
      },
    },
  });
  await activities.runAgent({
    path: workdir,
    workspaceKey: 'key',
    role: 'coder',
    spec: 'x',
    llmBaseUrl: 'http://127.0.0.1:1/v1',
    runKey: 'rk-test-key-value',
    maxSeconds: 5,
    skipPrBody: true,
  });
  assert.deepEqual(seen, FILES);
  assert.equal(await hasHeldConfig(workdir), false);
});
