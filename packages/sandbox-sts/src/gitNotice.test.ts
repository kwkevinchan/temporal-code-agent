import { strict as assert } from 'node:assert';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GIT_GUARD_PATH, gitNotice, skipPluginSdkInstall } from './gitNotice';
import { buildOpenCodeConfig, OpenCodeRunner } from './openCodeRunner';

type Hook = (input: { tool: string }, output: { args: { command?: string } }) => Promise<void>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const guard = require(GIT_GUARD_PATH) as Record<string, () => Promise<{ 'tool.execute.before': Hook }>>;

async function refusal(command: string, tool = 'bash'): Promise<string | undefined> {
  const hooks = await guard.CodeAgentGitGuard();
  return hooks['tool.execute.before']({ tool }, { args: { command } }).then(
    () => undefined,
    (error: Error) => error.message,
  );
}

test('the guard answers Git remote, Git host and token commands with the notice', async () => {
  // OpenCode refuses a plugin module with any export that is not a plugin function.
  assert.deepEqual(Object.values(guard).map(value => typeof value), ['function']);
  process.env.CODE_AGENT_GIT_NOTICE = gitNotice(true);
  try {
    for (const command of [
      'git commit -m "x"',
      'git push origin main',
      'git -C repo remote -v',
      'npm test && git push',
      'gh pr create',
      'glab mr list',
      'curl https://git.example/api',
      'echo $(curl -s x)',
      'echo "$GITHUB_TOKEN"',
      'printenv GITLAB_TOKEN',
      `node -e 'console.log(process.env.GITHUB_TOKEN)'`,
      `python3 -c 'import os; print(os.environ["GITLAB_TOKEN"])'`,
    ]) {
      assert.equal(await refusal(command), gitNotice(true), command);
    }
    for (const command of [
      'git status',
      'git diff --stat',
      'git log --oneline',
      'git add -A',
      'npm test',
      'npx tsc --noEmit',
      'grep -rn GITHUB_TOKEN src',
      'grep -E "wget|curl|nc" src',
      'rg "(git push|gh )" docs',
      'echo curl',
    ]) {
      assert.equal(await refusal(command), undefined, command);
    }
    assert.equal(await refusal('git push', 'edit'), undefined);
  } finally {
    delete process.env.CODE_AGENT_GIT_NOTICE;
  }
});

test('the notice of a run says whether a pull request follows', async () => {
  const notices: (string | undefined)[] = [];
  const runner = new OpenCodeRunner(
    async options => {
      notices.push(options.env?.CODE_AGENT_GIT_NOTICE);
      assert.equal(options.env?.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
      return { code: 0, signal: null, stdout: '{"type":"text","part":{"text":"ok"}}\n', stderr: '', timedOut: false, aborted: false };
    },
    async () => {},
  );
  const base = { workdir: '/w', spec: 's', role: 'coder', llmBaseUrl: 'http://o/v1', runKey: 'run-key-secret', maxSeconds: 1 } as const;
  await runner.run({ ...base, changeRequest: {} });
  await runner.run({ ...base, changeRequest: {}, noPullRequest: true });
  await runner.run(base);
  assert.deepEqual(notices, [gitNotice(true), gitNotice(false), gitNotice(false)]);
  assert.match(buildOpenCodeConfig(base).plugin[0], /^file:.*opencode-git-guard\.mjs$/);
});

test('the plugin SDK is recorded as installed, and an existing setup is left alone', async () => {
  const home = await mkdtemp(join(tmpdir(), 'opencode-'));
  const env = { XDG_CONFIG_HOME: home };
  const manifest = join(home, 'opencode', 'package.json');
  try {
    await Promise.all([skipPluginSdkInstall(env), skipPluginSdkInstall(env)]);
    assert.ok((await stat(join(home, 'opencode', 'node_modules'))).isDirectory());
    assert.deepEqual((await readdir(join(home, 'opencode'))).sort(), ['node_modules', 'package-lock.json', 'package.json']);
    const lock = JSON.parse(await readFile(join(home, 'opencode', 'package-lock.json'), 'utf8'));
    assert.deepEqual(lock.packages[''].dependencies, JSON.parse(await readFile(manifest, 'utf8')).dependencies);
    await writeFile(manifest, '{}');
    await skipPluginSdkInstall(env);
    assert.equal(await readFile(manifest, 'utf8'), '{}');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
