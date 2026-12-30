import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ApplicationFailure } from '@temporalio/activity';
import { AGENT_COMMITTER_EMAIL, AGENT_COMMITTER_NAME } from '../../domain/shared/constants';
import { bundle, commitMemoryFiles, countAgentRevisions, listMemoryFiles, pushPatch } from '../git-cli/gitCli';
import { createGitHostFromEnv, GitHubHost, GitLabHost, SshGitHost } from './index';
import { findBlockedPaths } from '../../domain/security/blockedPaths';
import { redactSecrets } from '../../domain/security/redact';
import { type GitHost, type GitRemoteCredential } from '../../usecases/ports/gitHost';
import { LlmProxy } from '../http/orchestratorHttpServer';

function initBareAndSeedRepo(root: string): { bareDir: string; seedDir: string } {
  const bareDir = join(root, 'remote.git');
  const seedDir = join(root, 'seed');
  execFileSync('git', ['init', '--bare', '-q', bareDir]);
  execFileSync('git', ['clone', '-q', bareDir, seedDir]);
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: seedDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: seedDir });
  execFileSync('git', ['checkout', '-q', '-b', 'main'], { cwd: seedDir });
  execFileSync('mkdir', ['-p', '.github/workflows', '.gitlab', 'src', 'ci'], { cwd: seedDir });
  execFileSync('sh', ['-c', 'echo "export const x = 1;" > src/app.ts'], { cwd: seedDir });
  execFileSync('sh', ['-c', 'echo "name: ci" > .github/workflows/ci.yml'], { cwd: seedDir });
  execFileSync('sh', ['-c', 'echo "stages: [test]" > .gitlab-ci.yml'], { cwd: seedDir });
  execFileSync('sh', ['-c', 'echo "job: true" > .gitlab/template.yml'], { cwd: seedDir });
  execFileSync('sh', ['-c', 'echo "include: true" > ci/shared.yml'], { cwd: seedDir });
  execFileSync('git', ['add', '.'], { cwd: seedDir });
  execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: seedDir });
  execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: seedDir });
  return { bareDir, seedDir };
}

function makePatchFromSeed(seedDir: string, mutate: () => void): string {
  mutate();
  execFileSync('git', ['add', '-A'], { cwd: seedDir });
  const patch = execFileSync('git', ['diff', '--cached', '-M', 'HEAD'], { cwd: seedDir, encoding: 'utf8' });
  execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: seedDir });
  execFileSync('git', ['clean', '-fdq'], { cwd: seedDir });
  return patch;
}

function wrapHostWithLocalBareRemote(inner: GitHost, bareDir: string): GitHost {
  return {
    name: inner.name,
    defaultBlockedPaths: inner.defaultBlockedPaths,
    validateRepo: repo => inner.validateRepo(repo),
    branchUrls: (repo, base, branch) => inner.branchUrls(repo, base, branch),
    openChange: input => inner.openChange(input),
    findChange: (repo, head) => inner.findChange(repo, head),
    async getRemoteCredential(): Promise<GitRemoteCredential> {
      return { url: bareDir, cleanUrl: bareDir };
    },
  };
}

test('GitHubHost exchanges RS256 App JWT for installation token, refreshes before expiry, and opens PR idempotently', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const pubPem = publicKey.export({ type: 'pkcs1', format: 'pem' }).toString();

  let nowMs = Date.parse('2026-12-14T00:00:00.000Z');
  let tokenIssueCount = 0;
  let createPrCalls = 0;
  const openPrs: Array<{ html_url: string; number: number }> = [];

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const auth = (init?.headers as Record<string, string>)?.authorization ?? '';

    if (url === 'https://api.github.com/repos/octo/demo/installation' && method === 'GET') {
      assert.ok(auth.startsWith('Bearer '));
      const jwt = auth.slice('Bearer '.length);
      const [h, p, s] = jwt.split('.');
      const verifier = createVerify('RSA-SHA256');
      verifier.update(`${h}.${p}`);
      verifier.end();
      assert.equal(verifier.verify(pubPem, Buffer.from(s, 'base64url')), true, 'App JWT signature must be valid RS256');
      const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
      assert.equal(payload.iss, '4242');
      return new Response(JSON.stringify({ id: 9001 }), { status: 200 });
    }

    if (url === 'https://api.github.com/app/installations/9001/access_tokens' && method === 'POST') {
      tokenIssueCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}'));
      assert.deepEqual(body, { repositories: ['demo'] });
      const expiresAt = new Date(nowMs + 60 * 60 * 1000).toISOString();
      return new Response(
        JSON.stringify({ token: `ghs_secret_token_${tokenIssueCount}`, expires_at: expiresAt }),
        { status: 201 },
      );
    }

    if (url.startsWith('https://api.github.com/repos/octo/demo/pulls?') && method === 'GET') {
      const head = new URL(url).searchParams.get('head');
      const items = !head || head === 'octo:code-agent/ws-1' ? openPrs : [];
      return new Response(JSON.stringify(items), { status: 200 });
    }

    if (url === 'https://api.github.com/repos/octo/demo/pulls' && method === 'POST') {
      createPrCalls += 1;
      const pr = { html_url: 'https://github.com/octo/demo/pull/77', number: 77 };
      openPrs.push(pr);
      return new Response(JSON.stringify(pr), { status: 201 });
    }

    throw new Error(`unexpected fetch: ${method} ${url}`);
  };

  const host = new GitHubHost({
    appId: '4242',
    privateKeyPem: pem,
    fetchImpl: fakeFetch,
    now: () => nowMs,
  });

  // First credential fetch mints token #1; second call 10m later reuses cached token.
  const cred1 = await host.getRemoteCredential('octo/demo');
  assert.ok(cred1.url.includes('x-access-token:ghs_secret_token_1@github.com/octo/demo.git'));
  assert.equal(cred1.cleanUrl, 'https://github.com/octo/demo.git');
  nowMs += 10 * 60 * 1000;
  const cred1Cached = await host.getRemoteCredential('octo/demo');
  assert.equal(cred1Cached.url, cred1.url);
  assert.equal(tokenIssueCount, 1);

  // Advance to 56m (within 5m refresh margin) -> must refresh token #2.
  nowMs += 46 * 60 * 1000;
  const cred2 = await host.getRemoteCredential('octo/demo');
  assert.ok(cred2.url.includes('ghs_secret_token_2'));
  assert.equal(tokenIssueCount, 2);

  // Open PR creates PR #77; retrying openChange returns existing PR without POSTing again.
  const pr1 = await host.openChange({
    repo: 'octo/demo',
    baseBranch: 'main',
    headBranch: 'code-agent/ws-1',
    title: 'Fix bug',
  });
  assert.deepEqual(pr1, { changeUrl: 'https://github.com/octo/demo/pull/77', changeNumber: 77 });
  assert.equal(createPrCalls, 1);
  assert.ok(!JSON.stringify(pr1).includes('ghs_secret_token'));

  const prRetry = await host.openChange({
    repo: 'octo/demo',
    baseBranch: 'main',
    headBranch: 'code-agent/ws-1',
    title: 'Fix bug',
  });
  assert.deepEqual(prRetry, pr1);
  assert.equal(createPrCalls, 1, 'must not reopen PR when one is already open for the branch');

  const found = await host.findChange('octo/demo', 'code-agent/ws-1');
  assert.deepEqual(found, pr1);
  assert.equal(createPrCalls, 1, 'findChange must not create a PR');
  const missing = await host.findChange('octo/demo', 'code-agent/no-pr');
  assert.deepEqual(missing, {});
});

test('GitLabHost supports self-hosted URL, multi-level groups, idempotent MR creation, and clear auth errors without leaking token', async () => {
  const secretToken = 'glpat-super-secret-value-12345';
  let createMrCalls = 0;
  const openMrs: Array<{ web_url: string; iid: number }> = [];
  let forceAuthStatus: number | undefined;

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = init?.headers as Record<string, string>;
    assert.equal(headers['PRIVATE-TOKEN'], secretToken);

    if (forceAuthStatus) {
      return new Response(`{"message":"401 Unauthorized ${secretToken}"}`, { status: forceAuthStatus });
    }

    const encodedProject = encodeURIComponent('corp/platform/payments/api');
    const base = `https://gitlab.internal.example.com/api/v4/projects/${encodedProject}/merge_requests`;

    if (url.startsWith(`${base}?`) && method === 'GET') {
      const source = new URL(url).searchParams.get('source_branch');
      const items = !source || source === 'code-agent/pay-1' ? openMrs : [];
      return new Response(JSON.stringify(items), { status: 200 });
    }
    if (url === base && method === 'POST') {
      createMrCalls += 1;
      const mr = {
        web_url: 'https://gitlab.internal.example.com/corp/platform/payments/api/-/merge_requests/19',
        iid: 19,
      };
      openMrs.push(mr);
      return new Response(JSON.stringify(mr), { status: 201 });
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };

  const host = new GitLabHost({
    baseUrl: 'https://gitlab.internal.example.com/',
    token: secretToken,
    fetchImpl: fakeFetch,
  });

  const repo = 'corp/platform/payments/api';
  assert.equal(host.validateRepo(repo), true);
  assert.equal(host.validateRepo('single'), false);
  assert.equal(host.validateRepo('corp/../escape'), false);

  const cred = await host.getRemoteCredential(repo);
  assert.equal(
    cred.url,
    `https://oauth2:${secretToken}@gitlab.internal.example.com/corp/platform/payments/api.git`,
  );
  assert.equal(cred.cleanUrl, 'https://gitlab.internal.example.com/corp/platform/payments/api.git');

  const mr1 = await host.openChange({
    repo,
    baseBranch: 'main',
    headBranch: 'code-agent/pay-1',
    title: 'Add health check',
  });
  assert.deepEqual(mr1, {
    changeUrl: 'https://gitlab.internal.example.com/corp/platform/payments/api/-/merge_requests/19',
    changeNumber: 19,
  });
  assert.equal(createMrCalls, 1);
  assert.ok(!JSON.stringify(mr1).includes(secretToken));

  const mrRetry = await host.openChange({
    repo,
    baseBranch: 'main',
    headBranch: 'code-agent/pay-1',
    title: 'Add health check',
  });
  assert.deepEqual(mrRetry, mr1);
  assert.equal(createMrCalls, 1, 'must reuse existing open MR on retry');

  const found = await host.findChange(repo, 'code-agent/pay-1');
  assert.deepEqual(found, mr1);
  assert.equal(createMrCalls, 1, 'findChange must not create an MR');
  const missing = await host.findChange(repo, 'code-agent/no-mr');
  assert.deepEqual(missing, {});

  // Expired/unauthorized token throws clear error without leaking token value.
  forceAuthStatus = 401;
  await assert.rejects(
    host.openChange({
      repo,
      baseBranch: 'main',
      headBranch: 'code-agent/pay-2',
      title: 'Should fail',
    }),
    (err: unknown) => {
      const msg = (err as Error).message;
      assert.match(msg, /HTTP 401/);
      assert.match(msg, /expired, revoked, or lacks required scopes/);
      assert.ok(!msg.includes(secretToken), 'error must never leak GitLab token');
      return true;
    },
  );
});

test('pushPatch blocks CI config paths (add, modify, delete, rename in/out, GIT_BLOCKED_PATHS) without committing or pushing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-block-test-'));
  const prevAllowed = process.env.GIT_ALLOWED_REPOS;
  process.env.GIT_ALLOWED_REPOS = 'octo/demo,corp/sub/app';
  try {
    const { bareDir, seedDir } = initBareAndSeedRepo(root);
    const orchDir = join(root, 'orch');
    await mkdir(orchDir, { recursive: true });

    const githubStub: GitHost = wrapHostWithLocalBareRemote(
      new GitHubHost({
        appId: '1',
        privateKeyPem: 'unused',
        fetchImpl: async () => new Response('[]', { status: 200 }),
      }),
      bareDir,
    );
    const gitlabStub: GitHost = wrapHostWithLocalBareRemote(
      new GitLabHost({
        token: 'unused',
        fetchImpl: async () => new Response('[]', { status: 200 }),
      }),
      bareDir,
    );

    const cases: Array<{ name: string; host: GitHost; repo: string; extra?: string[]; patch: string; expectPath: string }> = [
      {
        name: 'GitHub add workflow',
        host: githubStub,
        repo: 'octo/demo',
        patch: makePatchFromSeed(seedDir, () => {
          execFileSync('sh', ['-c', 'echo "name: evil" > .github/workflows/evil.yml'], { cwd: seedDir });
        }),
        expectPath: '.github/workflows/evil.yml',
      },
      {
        name: 'GitHub modify workflow',
        host: githubStub,
        repo: 'octo/demo',
        patch: makePatchFromSeed(seedDir, () => {
          execFileSync('sh', ['-c', 'echo "run: evil" >> .github/workflows/ci.yml'], { cwd: seedDir });
        }),
        expectPath: '.github/workflows/ci.yml',
      },
      {
        name: 'GitHub delete workflow',
        host: githubStub,
        repo: 'octo/demo',
        patch: makePatchFromSeed(seedDir, () => {
          execFileSync('rm', ['.github/workflows/ci.yml'], { cwd: seedDir });
        }),
        expectPath: '.github/workflows/ci.yml',
      },
      {
        name: 'GitHub rename out of workflows',
        host: githubStub,
        repo: 'octo/demo',
        patch: makePatchFromSeed(seedDir, () => {
          execFileSync('git', ['mv', '.github/workflows/ci.yml', 'src/moved.yml'], { cwd: seedDir });
        }),
        expectPath: '.github/workflows/ci.yml',
      },
      {
        name: 'GitHub rename into workflows',
        host: githubStub,
        repo: 'octo/demo',
        patch: makePatchFromSeed(seedDir, () => {
          execFileSync('git', ['mv', 'src/app.ts', '.github/workflows/injected.yml'], { cwd: seedDir });
        }),
        expectPath: '.github/workflows/injected.yml',
      },
      {
        name: 'GitLab modify .gitlab-ci.yml',
        host: gitlabStub,
        repo: 'corp/sub/app',
        patch: makePatchFromSeed(seedDir, () => {
          execFileSync('sh', ['-c', 'echo "evil: true" >> .gitlab-ci.yml'], { cwd: seedDir });
        }),
        expectPath: '.gitlab-ci.yml',
      },
      {
        name: 'GitLab modify .gitlab/**',
        host: gitlabStub,
        repo: 'corp/sub/app',
        patch: makePatchFromSeed(seedDir, () => {
          execFileSync('sh', ['-c', 'echo "evil: true" >> .gitlab/template.yml'], { cwd: seedDir });
        }),
        expectPath: '.gitlab/template.yml',
      },
      {
        name: 'Extra GIT_BLOCKED_PATHS',
        host: gitlabStub,
        repo: 'corp/sub/app',
        extra: ['ci/**'],
        patch: makePatchFromSeed(seedDir, () => {
          execFileSync('sh', ['-c', 'echo "evil: true" >> ci/shared.yml'], { cwd: seedDir });
        }),
        expectPath: 'ci/shared.yml',
      },
    ];

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const branch = `code-agent/blocked-${i}`;
      await assert.rejects(
        pushPatch(
          { repo: c.repo, baseBranch: 'main', branch, patch: c.patch, title: c.name },
          { host: c.host, dir: orchDir, extraBlockedPaths: c.extra ?? [] },
        ),
        (err: unknown) => {
          assert.ok(err instanceof ApplicationFailure, `${c.name}: expected ApplicationFailure`);
          assert.equal(err.nonRetryable, true);
          assert.equal(err.type, 'BlockedPath');
          assert.ok(err.message.includes(c.expectPath), `${c.name}: expected ${c.expectPath} in "${err.message}"`);
          return true;
        },
      );
      const refs = execFileSync('git', ['branch', '--list', branch], { cwd: bareDir, encoding: 'utf8' }).trim();
      assert.equal(refs, '', `${c.name}: blocked patch must not push branch ${branch}`);
    }

    // Allowed normal file change succeeds under SSH fallback without changeUrl.
    const sshFallback = wrapHostWithLocalBareRemote(new SshGitHost(), bareDir);
    const okPatch = makePatchFromSeed(seedDir, () => {
      execFileSync('sh', ['-c', 'echo "export const y = 2;" >> src/app.ts'], { cwd: seedDir });
    });
    const pushed = await pushPatch(
      { repo: 'octo/demo', baseBranch: 'main', branch: 'code-agent/ok-1', patch: okPatch, title: 'Add y' },
      { host: sshFallback, dir: orchDir, extraBlockedPaths: [] },
    );
    assert.equal(pushed.branchUrl, 'https://github.com/octo/demo/tree/code-agent/ok-1');
    assert.equal(pushed.compareUrl, 'https://github.com/octo/demo/compare/main...code-agent/ok-1?expand=1');
    assert.equal(pushed.changeUrl, undefined);
    assert.equal(pushed.changeNumber, undefined);
    assert.deepEqual(pushed.files, ['src/app.ts']);
  } finally {
    if (prevAllowed === undefined) delete process.env.GIT_ALLOWED_REPOS;
    else process.env.GIT_ALLOWED_REPOS = prevAllowed;
    await rm(root, { recursive: true, force: true });
  }
});

test('createGitHostFromEnv defaults to SSH fallback when GIT_HOST is unset and redactSecrets scrubs tokens', async () => {
  const ssh = createGitHostFromEnv({});
  assert.equal(ssh.name, 'ssh');
  assert.deepEqual(await ssh.openChange({ repo: 'o/r', baseBranch: 'main', headBranch: 'b', title: 't' }), {});
  assert.deepEqual(await ssh.findChange('o/r', 'code-agent/b'), {});

  const scrubbed = redactSecrets(
    'fatal: unable to access https://oauth2:glpat-xyz999@gitlab.example.com/a/b.git/ token=glpat-xyz999',
    ['glpat-xyz999'],
  );
  assert.ok(!scrubbed.includes('glpat-xyz999'));
  assert.ok(scrubbed.includes('[REDACTED]'));
});

test('pushPatch is idempotent on retry for identical tree and rejects different content on same branch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-retry-test-'));
  const prevAllowed = process.env.GIT_ALLOWED_REPOS;
  process.env.GIT_ALLOWED_REPOS = 'octo/demo';
  try {
    const { bareDir, seedDir } = initBareAndSeedRepo(root);
    const orchDir = join(root, 'orch');
    await mkdir(orchDir, { recursive: true });

    let createPrCalls = 0;
    let failFirstOpen = true;
    const openPrs: Array<{ changeUrl: string; changeNumber: number }> = [];

    const host: GitHost = {
      name: 'github',
      defaultBlockedPaths: ['.github/workflows/**'],
      validateRepo: () => true,
      branchUrls: (repo, base, branch) => ({
        branchUrl: `https://github.com/${repo}/tree/${branch}`,
        compareUrl: `https://github.com/${repo}/compare/${base}...${branch}?expand=1`,
      }),
      async getRemoteCredential() {
        return { url: bareDir, cleanUrl: bareDir };
      },
      async openChange() {
        if (failFirstOpen) {
          failFirstOpen = false;
          throw new Error('GitHub API 503 temporary outage');
        }
        if (openPrs.length > 0) return openPrs[0];
        createPrCalls += 1;
        const created = { changeUrl: 'https://github.com/octo/demo/pull/88', changeNumber: 88 };
        openPrs.push(created);
        return created;
      },
      async findChange() {
        return openPrs[0] ?? {};
      },
    };

    const patch1 = makePatchFromSeed(seedDir, () => {
      execFileSync('sh', ['-c', 'echo "export const retryOk = true;" >> src/app.ts'], { cwd: seedDir });
    });

    // Attempt 1 pushes branch, then openChange fails with transient 503.
    await assert.rejects(
      pushPatch(
        { repo: 'octo/demo', baseBranch: 'main', branch: 'code-agent/retry-1', patch: patch1, title: 'Retry test' },
        { host, dir: orchDir, extraBlockedPaths: [] },
      ),
      /503/,
    );

    // Attempt 2 sees identical tree on remote branch, skips commit/push, and opens PR #88.
    const res2 = await pushPatch(
      { repo: 'octo/demo', baseBranch: 'main', branch: 'code-agent/retry-1', patch: patch1, title: 'Retry test' },
      { host, dir: orchDir, extraBlockedPaths: [] },
    );
    assert.equal(res2.changeUrl, 'https://github.com/octo/demo/pull/88');
    assert.equal(res2.changeNumber, 88);
    assert.equal(createPrCalls, 1);

    // Attempt 3 returns the exact same PR and sha without creating a second PR.
    const res3 = await pushPatch(
      { repo: 'octo/demo', baseBranch: 'main', branch: 'code-agent/retry-1', patch: patch1, title: 'Retry test' },
      { host, dir: orchDir, extraBlockedPaths: [] },
    );
    assert.equal(res3.changeUrl, res2.changeUrl);
    assert.equal(res3.sha, res2.sha);
    assert.equal(createPrCalls, 1);

    // Different patch targeting the same already-pushed branch fails non-retryably.
    const patchDifferent = makePatchFromSeed(seedDir, () => {
      execFileSync('sh', ['-c', 'echo "export const different = true;" >> src/app.ts'], { cwd: seedDir });
    });
    await assert.rejects(
      pushPatch(
        { repo: 'octo/demo', baseBranch: 'main', branch: 'code-agent/retry-1', patch: patchDifferent, title: 'Conflict' },
        { host, dir: orchDir, extraBlockedPaths: [] },
      ),
      (err: unknown) => {
        assert.ok(err instanceof ApplicationFailure);
        assert.equal(err.nonRetryable, true);
        assert.equal(err.type, 'BranchExists');
        return true;
      },
    );
  } finally {
    if (prevAllowed === undefined) delete process.env.GIT_ALLOWED_REPOS;
    else process.env.GIT_ALLOWED_REPOS = prevAllowed;
    await rm(root, { recursive: true, force: true });
  }
});

test('openChange recovers from a GitHub 422 or GitLab 409 race and redacts tokens on other errors', async () => {
  const ghToken = 'ghs_race_secret';
  let ghListCalls = 0;
  const ghFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/installation')) return new Response(JSON.stringify({ id: 1 }), { status: 200 });
    if (url.endsWith('/access_tokens')) {
      return new Response(JSON.stringify({ token: ghToken, expires_at: '2099-01-01T00:00:00.000Z' }), { status: 201 });
    }
    if (url.includes('/pulls?') && method === 'GET') {
      ghListCalls += 1;
      const prs = ghListCalls === 1 ? [] : [{ html_url: 'https://github.com/octo/demo/pull/3', number: 3 }];
      return new Response(JSON.stringify(prs), { status: 200 });
    }
    if (url.endsWith('/pulls') && method === 'POST') {
      return new Response(`already exists ${ghToken}`, { status: 422 });
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const github = new GitHubHost({
    appId: '1',
    privateKeyPem: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    fetchImpl: ghFetch,
  });
  const raced = await github.openChange({
    repo: 'octo/demo', baseBranch: 'main', headBranch: 'code-agent/r', title: 't',
  });
  assert.deepEqual(raced, { changeUrl: 'https://github.com/octo/demo/pull/3', changeNumber: 3 });
  assert.equal(ghListCalls, 2);

  const glToken = 'glpat-race-secret';
  let glListCalls = 0;
  const glFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      glListCalls += 1;
      const mrs = glListCalls === 1 ? [] : [{ web_url: 'https://gitlab.example.com/g/p/-/merge_requests/4', iid: 4 }];
      return new Response(JSON.stringify(mrs), { status: 200 });
    }
    return new Response(`conflict ${glToken}`, { status: 409 });
  };
  const gitlab = new GitLabHost({ baseUrl: 'https://gitlab.example.com', token: glToken, fetchImpl: glFetch });
  const mr = await gitlab.openChange({ repo: 'g/p', baseBranch: 'main', headBranch: 'code-agent/r', title: 't' });
  assert.deepEqual(mr, { changeUrl: 'https://gitlab.example.com/g/p/-/merge_requests/4', changeNumber: 4 });
  assert.equal(glListCalls, 2);

  const leaking: typeof fetch = async () => new Response(`nope ${glToken}`, { status: 500 });
  const failing = new GitLabHost({ token: glToken, fetchImpl: leaking });
  await assert.rejects(
    failing.openChange({ repo: 'g/p', baseBranch: 'main', headBranch: 'code-agent/x', title: 't' }),
    (err: unknown) => {
      const msg = (err as Error).message;
      assert.match(msg, /HTTP 500/);
      assert.ok(!msg.includes(glToken));
      return true;
    },
  );
});

test('workflow dotfiles stay blocked and owner/repo checks reject traversal', () => {
  assert.deepEqual(
    findBlockedPaths(['.github/workflows/.x.yml'], ['.github/workflows/**']),
    ['.github/workflows/.x.yml'],
  );
  const github = new GitHubHost({
    appId: '1',
    privateKeyPem: 'unused',
    fetchImpl: async () => new Response('[]', { status: 200 }),
  });
  assert.equal(github.validateRepo('octo/demo'), true);
  assert.equal(github.validateRepo('octo/demo/extra'), false);
  assert.equal(github.validateRepo('octo/../demo'), false);
  assert.equal(new SshGitHost().validateRepo('octo/demo'), true);
});

test('LlmProxy /bundle endpoint parses multi-level GitLab group repo paths and encoded branches', async () => {
  const seen: Array<{ repo: string; branch: string }> = [];
  const proxy = new LlmProxy({
    upstreamBaseUrl: 'http://127.0.0.1:1/v1',
    upstreamKey: 'unused',
    model: 'm',
    bundle: async (repo, branch) => {
      seen.push({ repo, branch });
      return Buffer.from('BUNDLE_BYTES');
    },
  });
  const port = await proxy.listen(0, '127.0.0.1');
  try {
    const key = await proxy.issue('wf-gl/1', 60_000, 10_000);
    const res = await fetch(
      `http://127.0.0.1:${port}/bundle/corp/platform/payments/api/${encodeURIComponent('release/v1.2')}`,
      { headers: { authorization: `Bearer ${key}` } },
    );
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'BUNDLE_BYTES');
    assert.deepEqual(seen, [{ repo: 'corp/platform/payments/api', branch: 'release/v1.2' }]);
  } finally {
    await proxy.close();
  }
});

function commitAsAgent(cwd: string, message: string) {
  execFileSync(
    'git',
    [
      '-c',
      `user.name=${AGENT_COMMITTER_NAME}`,
      '-c',
      `user.email=${AGENT_COMMITTER_EMAIL}`,
      'commit',
      '-q',
      '-m',
      message,
    ],
    { cwd },
  );
}

function trackingSshHost(bareDir: string, change: { changeUrl?: string; changeNumber?: number } = {}) {
  const stats = { opens: 0, finds: 0 };
  const host: GitHost = {
    name: 'ssh',
    defaultBlockedPaths: [],
    validateRepo: () => true,
    branchUrls: (repo, base, branch) => ({
      branchUrl: `https://github.com/${repo}/tree/${branch}`,
      compareUrl: `https://github.com/${repo}/compare/${base}...${branch}?expand=1`,
    }),
    async getRemoteCredential() {
      return { url: bareDir, cleanUrl: bareDir };
    },
    async openChange() {
      stats.opens += 1;
      return {};
    },
    async findChange() {
      stats.finds += 1;
      return change;
    },
  };
  return { host, stats };
}

test('pushPatch revise mode fast-forwards the existing branch and looks up the PR instead of opening one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-revise-test-'));
  const prevAllowed = process.env.GIT_ALLOWED_REPOS;
  process.env.GIT_ALLOWED_REPOS = 'octo/demo';
  try {
    const { bareDir, seedDir } = initBareAndSeedRepo(root);
    const orchDir = join(root, 'orch');
    await mkdir(orchDir, { recursive: true });
    const branch = 'code-agent/revise-1';

    execFileSync('git', ['checkout', '-q', '-b', branch], { cwd: seedDir });
    execFileSync('sh', ['-c', 'echo "export const v = 1;" >> src/app.ts'], { cwd: seedDir });
    execFileSync('git', ['add', '-A'], { cwd: seedDir });
    commitAsAgent(seedDir, 'agent v1');
    execFileSync('git', ['push', '-q', 'origin', branch], { cwd: seedDir });
    const parentSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: seedDir, encoding: 'utf8' }).trim();

    const patch = makePatchFromSeed(seedDir, () => {
      execFileSync('sh', ['-c', 'echo "export const v = 2;" >> src/app.ts'], { cwd: seedDir });
    });

    const { host, stats } = trackingSshHost(bareDir, {
      changeUrl: 'https://github.com/octo/demo/pull/12',
      changeNumber: 12,
    });
    const pushed = await pushPatch(
      {
        repo: 'octo/demo',
        baseBranch: 'main',
        branch,
        patch,
        title: 'agent v2',
        revise: true,
      },
      { host, dir: orchDir, extraBlockedPaths: [] },
    );

    assert.equal(stats.opens, 0, 'revise mode must not call openChange');
    assert.equal(stats.finds, 1);
    assert.equal(pushed.changeUrl, 'https://github.com/octo/demo/pull/12');
    assert.equal(pushed.changeNumber, 12);
    assert.deepEqual(pushed.files, ['src/app.ts']);
    assert.equal(pushed.branchUrl, `https://github.com/octo/demo/tree/${branch}`);

    execFileSync('git', ['fetch', '-q', 'origin', branch], { cwd: seedDir });
    const remoteSha = execFileSync('git', ['rev-parse', `origin/${branch}`], {
      cwd: seedDir,
      encoding: 'utf8',
    }).trim();
    assert.equal(remoteSha, pushed.sha);
    execFileSync('git', ['merge-base', '--is-ancestor', parentSha, remoteSha], { cwd: seedDir });
    const log = execFileSync('git', ['rev-list', '--count', `${parentSha}..${remoteSha}`], {
      cwd: seedDir,
      encoding: 'utf8',
    }).trim();
    assert.equal(log, '1', 'revise push must add exactly one fast-forward commit');

    // Idempotent retry: same tree already on remote head -> skip push, still findChange.
    const retried = await pushPatch(
      {
        repo: 'octo/demo',
        baseBranch: 'main',
        branch,
        patch,
        title: 'agent v2',
        revise: true,
      },
      { host, dir: orchDir, extraBlockedPaths: [] },
    );
    assert.equal(retried.sha, pushed.sha);
    assert.equal(stats.opens, 0);
    assert.equal(stats.finds, 2);
    const countAfterRetry = execFileSync('git', ['rev-list', '--count', `origin/main..origin/${branch}`], {
      cwd: seedDir,
      encoding: 'utf8',
    }).trim();
    assert.equal(countAfterRetry, '2'); // original agent v1 + v2, no third commit
  } finally {
    if (prevAllowed === undefined) delete process.env.GIT_ALLOWED_REPOS;
    else process.env.GIT_ALLOWED_REPOS = prevAllowed;
    await rm(root, { recursive: true, force: true });
  }
});

test('pushPatch revise mode: conflicting patch and non-fast-forward remote are non-retryable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-revise-err-'));
  const prevAllowed = process.env.GIT_ALLOWED_REPOS;
  process.env.GIT_ALLOWED_REPOS = 'octo/demo';
  try {
    const { bareDir, seedDir } = initBareAndSeedRepo(root);
    const orchDir = join(root, 'orch');
    await mkdir(orchDir, { recursive: true });
    const { host } = trackingSshHost(bareDir);

    const conflictBranch = 'code-agent/conflict-1';
    execFileSync('git', ['checkout', '-q', '-b', conflictBranch], { cwd: seedDir });
    execFileSync('sh', ['-c', 'echo "export const v = 1;" >> src/app.ts'], { cwd: seedDir });
    execFileSync('git', ['add', '-A'], { cwd: seedDir });
    commitAsAgent(seedDir, 'agent v1');
    execFileSync('git', ['push', '-q', 'origin', conflictBranch], { cwd: seedDir });

    const stalePatch = makePatchFromSeed(seedDir, () => {
      execFileSync('sh', ['-c', 'echo "export const v = 2;" >> src/app.ts'], { cwd: seedDir });
    });
    execFileSync('sh', ['-c', 'echo "export const v = 9;" >> src/app.ts'], { cwd: seedDir });
    execFileSync('git', ['add', '-A'], { cwd: seedDir });
    commitAsAgent(seedDir, 'someone else');
    execFileSync('git', ['push', '-q', 'origin', conflictBranch], { cwd: seedDir });

    await assert.rejects(
      pushPatch(
        {
          repo: 'octo/demo',
          baseBranch: 'main',
          branch: conflictBranch,
          patch: stalePatch,
          title: 'stale',
          revise: true,
        },
        { host, dir: orchDir, extraBlockedPaths: [] },
      ),
      (err: unknown) => {
        assert.ok(err instanceof ApplicationFailure);
        assert.equal(err.nonRetryable, true);
        assert.equal(err.type, 'PatchApplyFailed');
        assert.match(err.message, /does not apply/);
        return true;
      },
    );

    const raceBranch = 'code-agent/race-1';
    execFileSync('git', ['checkout', '-q', 'main'], { cwd: seedDir });
    execFileSync('git', ['checkout', '-q', '-b', raceBranch], { cwd: seedDir });
    execFileSync('sh', ['-c', 'echo "export const race = 1;" >> src/app.ts'], { cwd: seedDir });
    execFileSync('git', ['add', '-A'], { cwd: seedDir });
    commitAsAgent(seedDir, 'race base');
    execFileSync('git', ['push', '-q', 'origin', raceBranch], { cwd: seedDir });
    const racePatch = makePatchFromSeed(seedDir, () => {
      execFileSync('sh', ['-c', 'echo "export const extra = true;" >> src/other.ts'], { cwd: seedDir });
    });

    await assert.rejects(
      pushPatch(
        {
          repo: 'octo/demo',
          baseBranch: 'main',
          branch: raceBranch,
          patch: racePatch,
          title: 'race',
          revise: true,
        },
        {
          host,
          dir: orchDir,
          extraBlockedPaths: [],
          beforePush: async () => {
            execFileSync('sh', ['-c', 'echo competing >> src/app.ts'], { cwd: seedDir });
            execFileSync('git', ['add', '-A'], { cwd: seedDir });
            commitAsAgent(seedDir, 'competing push');
            execFileSync('git', ['push', '-q', 'origin', raceBranch], { cwd: seedDir });
          },
        },
      ),
      (err: unknown) => {
        assert.ok(err instanceof ApplicationFailure);
        assert.equal(err.nonRetryable, true);
        assert.equal(err.type, 'NonFastForward');
        assert.match(err.message, /fast-forward/);
        return true;
      },
    );
  } finally {
    if (prevAllowed === undefined) delete process.env.GIT_ALLOWED_REPOS;
    else process.env.GIT_ALLOWED_REPOS = prevAllowed;
    await rm(root, { recursive: true, force: true });
  }
});

test('pushPatch revise mode uses findChange on GitHub and GitLab and never POSTs a new PR/MR', async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-revise-hosts-'));
  const prevAllowed = process.env.GIT_ALLOWED_REPOS;
  process.env.GIT_ALLOWED_REPOS = 'octo/demo,corp/sub/app';
  try {
    const { bareDir, seedDir } = initBareAndSeedRepo(root);
    const orchDir = join(root, 'orch');
    await mkdir(orchDir, { recursive: true });
    const branch = 'code-agent/host-rev';
    execFileSync('git', ['checkout', '-q', '-b', branch], { cwd: seedDir });
    execFileSync('sh', ['-c', 'echo "export const h = 1;" >> src/app.ts'], { cwd: seedDir });
    execFileSync('git', ['add', '-A'], { cwd: seedDir });
    commitAsAgent(seedDir, 'agent start');
    execFileSync('git', ['push', '-q', 'origin', branch], { cwd: seedDir });
    const patch = makePatchFromSeed(seedDir, () => {
      execFileSync('sh', ['-c', 'echo "export const h = 2;" >> src/app.ts'], { cwd: seedDir });
    });

    let ghPosts = 0;
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const github = wrapHostWithLocalBareRemote(
      new GitHubHost({
        appId: '1',
        privateKeyPem: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
        fetchImpl: async (input, init) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (url.endsWith('/installation')) return new Response(JSON.stringify({ id: 1 }), { status: 200 });
          if (url.endsWith('/access_tokens')) {
            return new Response(
              JSON.stringify({ token: 'ghs_unused', expires_at: '2099-01-01T00:00:00.000Z' }),
              { status: 201 },
            );
          }
          if (url.includes('/pulls') && method === 'POST') {
            ghPosts += 1;
            return new Response('should not create', { status: 500 });
          }
          if (url.includes('/pulls?') && method === 'GET') {
            return new Response(
              JSON.stringify([{ html_url: 'https://github.com/octo/demo/pull/5', number: 5 }]),
              { status: 200 },
            );
          }
          throw new Error(`unexpected fetch: ${method} ${url}`);
        },
      }),
      bareDir,
    );
    const ghPushed = await pushPatch(
      { repo: 'octo/demo', baseBranch: 'main', branch, patch, title: 'revise gh', revise: true },
      { host: github, dir: orchDir, extraBlockedPaths: [] },
    );
    assert.equal(ghPosts, 0);
    assert.equal(ghPushed.changeUrl, 'https://github.com/octo/demo/pull/5');

    let glPosts = 0;
    const gitlab = wrapHostWithLocalBareRemote(
      new GitLabHost({
        token: 'glpat-unused',
        fetchImpl: async (input, init) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (method === 'POST') {
            glPosts += 1;
            return new Response('should not create', { status: 500 });
          }
          return new Response(
            JSON.stringify([{ web_url: 'https://gitlab.example.com/corp/sub/app/-/merge_requests/8', iid: 8 }]),
            { status: 200 },
          );
        },
      }),
      bareDir,
    );
    const glPushed = await pushPatch(
      { repo: 'corp/sub/app', baseBranch: 'main', branch, patch, title: 'revise gl', revise: true },
      { host: gitlab, dir: join(root, 'orch-gl'), extraBlockedPaths: [] },
    );
    assert.equal(glPosts, 0);
    assert.equal(glPushed.changeUrl, 'https://gitlab.example.com/corp/sub/app/-/merge_requests/8');
  } finally {
    if (prevAllowed === undefined) delete process.env.GIT_ALLOWED_REPOS;
    else process.env.GIT_ALLOWED_REPOS = prevAllowed;
    await rm(root, { recursive: true, force: true });
  }
});

test('countAgentRevisions counts code-agent commits on targetBranch that are not on baseBranch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-count-rev-'));
  const prevAllowed = process.env.GIT_ALLOWED_REPOS;
  process.env.GIT_ALLOWED_REPOS = 'octo/demo';
  try {
    const { bareDir, seedDir } = initBareAndSeedRepo(root);
    const orchDir = join(root, 'orch');
    await mkdir(orchDir, { recursive: true });
    const { host } = trackingSshHost(bareDir);
    const branch = 'code-agent/count-1';

    execFileSync('git', ['checkout', '-q', '-b', branch], { cwd: seedDir });
    execFileSync('sh', ['-c', 'echo "a" >> src/app.ts'], { cwd: seedDir });
    execFileSync('git', ['add', '-A'], { cwd: seedDir });
    commitAsAgent(seedDir, 'agent 1');
    execFileSync('sh', ['-c', 'echo "human" >> src/app.ts'], { cwd: seedDir });
    execFileSync('git', ['add', '-A'], { cwd: seedDir });
    execFileSync('git', ['commit', '-q', '-m', 'human tweak'], { cwd: seedDir });
    execFileSync('sh', ['-c', 'echo "b" >> src/app.ts'], { cwd: seedDir });
    execFileSync('git', ['add', '-A'], { cwd: seedDir });
    commitAsAgent(seedDir, 'agent 2');
    execFileSync('git', ['push', '-q', 'origin', branch], { cwd: seedDir });

    const count = await countAgentRevisions(
      { repo: 'octo/demo', baseBranch: 'main', targetBranch: branch },
      { host, dir: orchDir },
    );
    assert.equal(count, 2);
  } finally {
    if (prevAllowed === undefined) delete process.env.GIT_ALLOWED_REPOS;
    else process.env.GIT_ALLOWED_REPOS = prevAllowed;
    await rm(root, { recursive: true, force: true });
  }
});

test('countAgentRevisions does not count the repository-memory commit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-count-mem-'));
  const prevAllowed = process.env.GIT_ALLOWED_REPOS;
  process.env.GIT_ALLOWED_REPOS = 'octo/demo';
  try {
    const { bareDir, seedDir } = initBareAndSeedRepo(root);
    const orchDir = join(root, 'orch');
    await mkdir(orchDir, { recursive: true });
    const { host } = trackingSshHost(bareDir);
    const branch = 'code-agent/count-mem';
    execFileSync('git', ['checkout', '-q', '-b', branch], { cwd: seedDir });
    execFileSync('sh', ['-c', 'echo "a" >> src/app.ts'], { cwd: seedDir });
    execFileSync('git', ['add', '-A'], { cwd: seedDir });
    commitAsAgent(seedDir, 'agent 1');
    execFileSync('sh', ['-c', 'echo "m" > memory.txt'], { cwd: seedDir });
    execFileSync('git', ['add', '-A'], { cwd: seedDir });
    commitAsAgent(seedDir, 'chore: repository memory');
    execFileSync('git', ['push', '-q', 'origin', branch], { cwd: seedDir });
    const count = await countAgentRevisions(
      { repo: 'octo/demo', baseBranch: 'main', targetBranch: branch },
      { host, dir: orchDir },
    );
    assert.equal(count, 1);
  } finally {
    if (prevAllowed === undefined) delete process.env.GIT_ALLOWED_REPOS;
    else process.env.GIT_ALLOWED_REPOS = prevAllowed;
    await rm(root, { recursive: true, force: true });
  }
});

test('host.validateRepo enforces provider depth limits even when GIT_ALLOWED_REPOS uses recursive wildcards', async () => {
  const prevAllowed = process.env.GIT_ALLOWED_REPOS;
  const prevWritable = process.env.GIT_WRITABLE_REPOS;
  const prevReadable = process.env.GIT_READABLE_REPOS;
  process.env.GIT_ALLOWED_REPOS = 'octo/**';
  delete process.env.GIT_WRITABLE_REPOS;
  delete process.env.GIT_READABLE_REPOS;
  try {
    // Even if GIT_ALLOWED_REPOS has a recursive wildcard, GitHub/SSH still enforce 2 segments
    const ssh = new SshGitHost();
    assert.equal(ssh.validateRepo('octo/sub/demo'), false);
    const gitlab = new GitLabHost({ token: 'glpat-test' });
    assert.equal(gitlab.validateRepo('octo/sub/demo'), true);
    const root = mkdtempSync(join(tmpdir(), 'git-host-wc-'));
    try {
      await assert.rejects(
        pushPatch(
          { repo: 'octo/sub/demo', baseBranch: 'main', branch: 'code-agent/wc-depth', patch: '', title: 't' },
          { host: ssh, dir: root },
        ),
        /repo not allowed: octo\/sub\/demo/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  } finally {
    if (prevAllowed === undefined) delete process.env.GIT_ALLOWED_REPOS;
    else process.env.GIT_ALLOWED_REPOS = prevAllowed;
    if (prevWritable === undefined) delete process.env.GIT_WRITABLE_REPOS;
    else process.env.GIT_WRITABLE_REPOS = prevWritable;
    if (prevReadable === undefined) delete process.env.GIT_READABLE_REPOS;
    else process.env.GIT_READABLE_REPOS = prevReadable;
  }
});

test('only a bundle can skip the readable allowlist', async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-skip-readable-'));
  const names = ['GIT_ALLOWED_REPOS', 'GIT_WRITABLE_REPOS', 'GIT_READABLE_REPOS'];
  const previous = names.map(name => process.env[name]);
  for (const name of names) delete process.env[name];
  process.env.GIT_ALLOWED_REPOS = 'octo/listed';
  try {
    const { bareDir } = initBareAndSeedRepo(root);
    const { host } = trackingSshHost(bareDir);
    const repo = 'octo/unlisted';
    const branch = 'code-agent/skip';
    const options = { host, dir: join(root, 'orch'), skipReadableCheck: true };

    assert.ok((await bundle(repo, 'main', options)).length > 0);
    await assert.rejects(bundle(repo, 'main', { ...options, skipReadableCheck: false }), /repo not allowed/);
    const refusing = { ...options, host: { ...host, validateRepo: () => false } };
    await assert.rejects(bundle(repo, 'main', refusing), /repo not allowed/);
    await assert.rejects(bundle(repo, '../main', options), /bad branch/);

    const others = {
      pushPatch: () => pushPatch({ repo, baseBranch: 'main', branch, patch: '', title: 't' }, options),
      countAgentRevisions: () => countAgentRevisions({ repo, baseBranch: 'main', targetBranch: branch }, options),
      listMemoryFiles: () => listMemoryFiles({ repo, branch: 'main' }, options),
      commitMemoryFiles: () =>
        commitMemoryFiles(
          { repo, baseBranch: 'main', branch, title: 't', files: [{ name: 'a.md', content: 'x' }] },
          options,
        ),
    };
    for (const [name, call] of Object.entries(others)) {
      await assert.rejects(call(), /repo not allowed/, name);
    }
  } finally {
    names.forEach((name, i) => {
      if (previous[i] === undefined) delete process.env[name];
      else process.env[name] = previous[i];
    });
    await rm(root, { recursive: true, force: true });
  }
});

test('GitLab merge request description keeps command lines as text, except in a closed code block', async () => {
  let description = '';
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return new Response('[]');
    description = (JSON.parse(String(init.body)) as { description: string }).description;
    return new Response(JSON.stringify({ web_url: 'https://gitlab.example.com/mr/1', iid: 1 }), { status: 201 });
  }) as typeof fetch;
  const gitlab = new GitLabHost({ baseUrl: 'https://gitlab.example.com', token: 'glpat-test', fetchImpl });
  const body = ['/label ~x', '  /assign @y', 'a /b', '```sh', '/usr/bin/env', '```', '```', '/close'].join('\n');
  await gitlab.openChange({ repo: 'g/p', baseBranch: 'main', headBranch: 'code-agent/q', title: 't', body });
  assert.equal(
    description,
    ['\\/label ~x', '  \\/assign @y', 'a /b', '```sh', '/usr/bin/env', '```', '```', '\\/close'].join('\n'),
  );

  // Backticks after the opening fence make it inline code, so the next line is still a command.
  for (const inline of ['```x```', '```foo`bar']) {
    await gitlab.openChange({
      repo: 'g/p',
      baseBranch: 'main',
      headBranch: 'code-agent/q',
      title: 't',
      body: [inline, '/label ~x', '```'].join('\n'),
    });
    assert.equal(description, [inline, '\\/label ~x', '```'].join('\n'));
  }
});
