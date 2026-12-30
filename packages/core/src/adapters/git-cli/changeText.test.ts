import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { GitHost, OpenChangeInput } from '../../usecases/ports/gitHost';
import { GitHubHost } from '../git-host/github';
import { GitLabHost } from '../git-host/gitlab';
import { pushPatch } from './gitCli';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'change-text-'));
  const bare = join(root, 'remote.git');
  const seed = join(root, 'seed');
  execFileSync('git', ['init', '--bare', '-q', bare]);
  execFileSync('git', ['clone', '-q', bare, seed], { stdio: 'ignore' });
  git(seed, 'config', 'user.email', 'test@example.com');
  git(seed, 'config', 'user.name', 'Test');
  git(seed, 'checkout', '-q', '-b', 'main');
  writeFileSync(join(seed, 'app.txt'), 'one\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'initial');
  git(seed, 'push', '-q', 'origin', 'main');
  const patchFor = (content: string, ref = 'main') => {
    git(seed, 'fetch', '-q', 'origin');
    git(seed, 'checkout', '-q', `origin/${ref}`);
    writeFileSync(join(seed, 'app.txt'), content);
    const patch = git(seed, 'diff', 'HEAD');
    git(seed, 'checkout', '-q', '.');
    return patch;
  };
  const opened: OpenChangeInput[] = [];
  const host: GitHost = {
    name: 'ssh',
    defaultBlockedPaths: [],
    validateRepo: () => true,
    branchUrls: () => ({ branchUrl: 'https://example.test/b', compareUrl: 'https://example.test/c' }),
    getRemoteCredential: async () => ({ url: bare, cleanUrl: bare, redactTokens: ['s3cret-token'] }),
    openChange: async input => {
      opened.push(input);
      return {};
    },
    findChange: async () => ({}),
  };
  const dir = join(root, 'orch');
  mkdirSync(dir);
  return { root, bare, patchFor, opened, options: { host, dir } };
}

test('pushPatch fills the description after the change is staged, redacts it, and leaves it alone on revise', async () => {
  const saved = process.env.GIT_ALLOWED_REPOS;
  process.env.GIT_ALLOWED_REPOS = 'octo/demo';
  const { root, bare, patchFor, opened, options } = setup();
  const target = { repo: 'octo/demo', baseBranch: 'main' };
  const subject = (branch: string) => git(bare, 'log', '-1', '--format=%s', branch).trim();
  try {
    await pushPatch(
      {
        ...target,
        branch: 'code-agent/a',
        patch: patchFor('two\n'),
        title: 'Use s3cret-token',
        body: '{{summary}}\n{{diffStat}}\n{{verification}}\n{{workflowId}} {{workflowUrl}} {{keep}}',
        summary: 'Changed s3cret-token',
        verification: '- `npm test`: passed',
        workflowId: 'wf-1',
      },
      options,
    );
    assert.equal(opened[0].title, 'Use [REDACTED]');
    assert.equal(subject('code-agent/a'), 'Use [REDACTED]');
    assert.match(opened[0].body!, /^Changed \[REDACTED\]\n app\.txt \| 2 \+-\n 1 file changed/);
    assert.match(opened[0].body!, /- `npm test`: passed\nwf-1 wf-1 \{\{keep\}\}$/);

    // Tokens are also recognised by their shape.
    const jwt = `eyJ${'a'.repeat(10)}.${'b'.repeat(10)}.${'c'.repeat(10)}`;
    const tokens = `ghp_${'x'.repeat(36)} sk-${'y'.repeat(24)} ${jwt} Bearer ${'z'.repeat(20)}`;
    await pushPatch(
      { ...target, branch: 'code-agent/c', patch: patchFor('two-b\n'), title: tokens, body: tokens },
      options,
    );
    const shaped = '[redacted] [redacted] [redacted] Bearer [redacted]';
    assert.equal(opened[1].title, shaped);
    assert.equal(opened[1].body, shaped);
    assert.equal(subject('code-agent/c'), shaped);

    const pem = (body: string) => `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
    const glpat = `glpat-${'g'.repeat(20)}`;
    await pushPatch(
      {
        ...target,
        branch: 'code-agent/d',
        patch: patchFor('two-c\n'),
        title: `${glpat} -----BEGIN PRIVATE KEY----- MIIabc== -----END PRIVATE KEY-----`,
        body: `${glpat}\n${pem('MIIabc+/=')}\nbetween\n-----BEGIN PRIVATE KEY-----\nMIIcutoff`,
      },
      options,
    );
    assert.equal(opened[2].title, '[redacted] [redacted]');
    assert.equal(subject('code-agent/d'), '[redacted] [redacted]');
    assert.equal(opened[2].body, '[redacted]\n[redacted]\nbetween\n[redacted]');

    // Without a template the built-in description applies.
    await pushPatch(
      { ...target, branch: 'code-agent/b', patch: patchFor('three\n'), title: 'T', workflowUrl: 'https://ui/wf-2' },
      options,
    );
    assert.match(opened[3].body!, /## Summary[\s\S]*app\.txt[\s\S]*## Verification[\s\S]*https:\/\/ui\/wf-2/);

    await pushPatch(
      {
        ...target,
        branch: 'code-agent/a',
        patch: patchFor('four\n', 'code-agent/a'),
        title: 'Revised s3cret-token',
        body: 'new body',
        revise: true,
      },
      options,
    );
    assert.equal(opened.length, 4);
    assert.equal(subject('code-agent/a'), 'Revised [REDACTED]');
  } finally {
    if (saved === undefined) delete process.env.GIT_ALLOWED_REPOS;
    else process.env.GIT_ALLOWED_REPOS = saved;
    await rm(root, { recursive: true, force: true });
  }
});

test('the description reaches GitHub as `body` and GitLab as `description`', async () => {
  const sent: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    if (url.endsWith('/installation')) return reply({ id: 1 });
    if (url.endsWith('/access_tokens')) return reply({ token: 't', expires_at: '2999-01-01T00:00:00Z' }, 201);
    if (init?.method !== 'POST') return reply([]);
    sent.push(JSON.parse(String(init.body)));
    return reply({ number: 1, iid: 1 }, 201);
  };
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const change = { repo: 'octo/demo', baseBranch: 'main', headBranch: 'code-agent/a', title: 't', body: 'the body' };
  const github = new GitHubHost({
    appId: '1',
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    fetchImpl,
  });
  await github.openChange(change);
  await new GitLabHost({ token: 'glpat-x', fetchImpl }).openChange(change);
  assert.equal(sent[0].body, 'the body');
  assert.equal(sent[1].description, 'the body');
});

test('pushPatch revisions of one branch that overlap run one after the other', async () => {
  const saved = process.env.GIT_ALLOWED_REPOS;
  process.env.GIT_ALLOWED_REPOS = 'octo/demo';
  const { root, bare, patchFor, options } = setup();
  const target = { repo: 'octo/demo', baseBranch: 'main', branch: 'code-agent/a' };
  try {
    await pushPatch({ ...target, patch: patchFor('two\n'), title: 'first' }, options);
    const second = patchFor('three\n', 'code-agent/a');
    const third = patchFor('four\n', 'code-agent/a');
    let overlapping: Promise<unknown> | undefined;
    const revised = await pushPatch(
      { ...target, patch: second, title: 'second', revise: true },
      {
        ...options,
        beforePush: async () => {
          overlapping = pushPatch({ ...target, patch: third, title: 'third', revise: true }, options).catch(e => e);
          await new Promise(resolve => setTimeout(resolve, 1_000));
        },
      },
    );
    await overlapping;
    assert.match(git(bare, 'log', '--format=%H', 'code-agent/a'), new RegExp(revised.sha));
    assert.equal(git(bare, 'show', 'code-agent/a:app.txt'), 'three\n');
  } finally {
    if (saved === undefined) delete process.env.GIT_ALLOWED_REPOS;
    else process.env.GIT_ALLOWED_REPOS = saved;
    await rm(root, { recursive: true, force: true });
  }
});
