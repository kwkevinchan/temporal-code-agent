import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { orchestratorActivities } from '../temporal-activities';
import { bundle, pushPatch } from '../git-cli/gitCli';
import type { GitHost } from '../../usecases/ports/gitHost';
import { emptyMcpGatewayConfig } from '../mcp/config';
import { McpGateway } from '../mcp/gateway';
import { runContextFromStore } from '../mcp/runContext';
import { readRepoAccessRecords, readWriteApprovals } from '../../domain/security/approvalRecords';
import { findOrRecordWriteApproval } from '../mcp/writeApprovalStore';
import { LlmProxy } from '../http/orchestratorHttpServer';
import {
  addedRepoMessage,
  alreadyAddedMessage,
  unsupportedRunMessage,
  bundleDenial,
  needsApprovalMessage,
  pendingRepoCapMessage,
  rejectedRepoMessage,
  requestRepoAccess,
} from './repoAccess';
import { isReadable, isWritable, repoAccessEnabled, writableRepos } from '../env-config/repoAllowlistEnv';
import { matchesRepoAllowlist, matchesRepoPattern } from '../../domain/security/repoAllowlist';
import { createMemoryOrchestratorStores } from '../../adapters/store-memory/memoryStores';
import type { OrchestratorStores } from '../../domain/ledger/ports';

const ENV_KEYS = ['GIT_ALLOWED_REPOS', 'GIT_WRITABLE_REPOS', 'GIT_READABLE_REPOS', 'REPO_ACCESS_ENABLED', 'GIT_HOST'] as const;

async function withEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>, fn: () => Promise<void>) {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  try {
    for (const key of ENV_KEYS) {
      if (!(key in values)) continue;
      const next = values[key];
      if (next === undefined) delete process.env[key];
      else process.env[key] = next;
    }
    await fn();
  } finally {
    for (const key of ENV_KEYS) {
      const previous = saved[key];
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
}

function localHost(bareDir: string): GitHost {
  return {
    name: 'ssh',
    defaultBlockedPaths: [],
    validateRepo: () => true,
    branchUrls: (repo, base, branch) => ({
      branchUrl: `https://example.test/${repo}/tree/${branch}`,
      compareUrl: `https://example.test/${repo}/compare/${base}...${branch}`,
    }),
    async getRemoteCredential() {
      return { url: bareDir, cleanUrl: bareDir };
    },
    async openChange() {
      return {};
    },
    async findChange() {
      return {};
    },
  };
}

function seedBare(root: string): { bare: string; patch: string } {
  const bare = join(root, 'remote.git');
  const seed = join(root, 'seed');
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: seed });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: seed });
  writeFileSync(join(seed, 'README.md'), 'hello\n');
  execFileSync('git', ['add', '.'], { cwd: seed });
  execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: seed });
  execFileSync('git', ['init', '--bare', '-q', bare]);
  execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: seed });
  execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: seed });
  writeFileSync(join(seed, 'README.md'), 'hello world\n');
  const patch = execFileSync('git', ['diff', 'HEAD', '--', 'README.md'], { cwd: seed, encoding: 'utf8' });
  writeFileSync(join(seed, 'README.md'), 'hello\n');
  return { bare, patch };
}

test('readable is the writable list plus GIT_READABLE_REPOS, and GIT_ALLOWED_REPOS stays writable', async () => {
  await withEnv(
    {
      GIT_ALLOWED_REPOS: 'owner/app',
      GIT_WRITABLE_REPOS: 'owner/ops',
      GIT_READABLE_REPOS: 'owner/lib',
      REPO_ACCESS_ENABLED: undefined,
      GIT_HOST: undefined,
    },
    async () => {
      assert.deepEqual(writableRepos().sort(), ['owner/app', 'owner/ops']);
      assert.equal(isWritable('owner/app'), true);
      assert.equal(isWritable('owner/lib'), false);
      assert.equal(isReadable('owner/lib'), true);
      assert.equal(isReadable('owner/app'), true);
      assert.equal(isReadable('owner/nope'), false);
      assert.equal(repoAccessEnabled(), false);
    },
  );
});

test('push accepts only writable repos and a readable-only repo can still be bundled', async () => {
  const root = mkdtempSync(join(tmpdir(), 'repo-access-git-'));
  try {
    const { bare, patch } = seedBare(root);
    const host = localHost(bare);
    const dir = join(root, 'orch');
    await withEnv(
      {
        GIT_ALLOWED_REPOS: 'owner/app',
        GIT_WRITABLE_REPOS: undefined,
        GIT_READABLE_REPOS: 'owner/lib',
        GIT_HOST: undefined,
      },
      async () => {
        const packed = await bundle('owner/lib', 'main', { host, dir });
        assert.ok(packed.byteLength > 0);
        await assert.rejects(
          pushPatch(
            { repo: 'owner/lib', baseBranch: 'main', branch: 'code-agent/ws-1', patch, title: 'lib' },
            { host, dir },
          ),
          /repo not writable: owner\/lib/,
        );
        const pushed = await pushPatch(
          { repo: 'owner/app', baseBranch: 'main', branch: 'code-agent/ws-1', patch, title: 'app' },
          { host, dir },
        );
        assert.equal(pushed.files.includes('README.md'), true);
        await assert.rejects(bundle('owner/nope', 'main', { host, dir }), /repo not allowed: owner\/nope/);
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function listenProxy(stores: OrchestratorStores, opts: { guard: boolean; bundle?: (repo: string, branch: string) => Promise<Buffer> }) {
  let calls = 0;
  const proxy = new LlmProxy({
    upstreamBaseUrl: 'http://127.0.0.1:9/v1',
    upstreamKey: 'llm',
    model: 'm',
    runKeyStore: stores.runKeys,
    bundle: async (repo, branch) => {
      calls += 1;
      if (opts.bundle) return opts.bundle(repo, branch);
      return Buffer.from(`bundle:${repo}:${branch}`);
    },
    ...(opts.guard
      ? {
          repoAccess: {
            authorizeBundle: (runId: string, repo: string, branch: string) =>
              import('./repoAccess').then(mod => mod.authorizeBundleDownload(stores.runs, runId, repo, branch)),
            recordDownload: (runId: string, repo: string, branch: string) =>
              import('./repoAccess').then(mod =>
                mod.recordBundleDownload(stores.bundleDownloads, stores.runs, runId, repo, branch),
              ),
            listRepos: (runId: string) =>
              import('./repoAccess').then(mod => mod.listGrantedBundleRepos(stores.runs, 'http://orch', runId)),
          },
        }
      : {}),
  });
  const port = await proxy.listen(0, '127.0.0.1');
  return {
    port,
    calls: () => calls,
    close: () => proxy.close(),
  };
}

async function getBundle(port: number, key: string, repo: string, branch: string) {
  const res = await fetch(`http://127.0.0.1:${port}/bundle/${repo}/${encodeURIComponent(branch)}`, {
    headers: { authorization: `Bearer ${key}` },
  });
  const body = Buffer.from(await res.arrayBuffer());
  return { status: res.status, body };
}

test('/bundle returns 403 for a repo that is not on the run list and allows one that is', async () => {
  await withEnv(
    { GIT_ALLOWED_REPOS: 'owner/app', GIT_READABLE_REPOS: undefined, GIT_WRITABLE_REPOS: undefined, REPO_ACCESS_ENABLED: 'true' },
    async () => {
      const stores = createMemoryOrchestratorStores();
      await stores.runs.register({
        runId: 'run/1',
        trigger: 'automatic',
        initiator: 'alice',
        verified: true,
        upstreams: [],
        maxTokens: 100,
        ttlMs: 60_000,
      });
      await stores.runs.lockRun('run/1', async record => ({
        result: true,
        update: { extra: { ...(record?.extra ?? {}), repos: [{ repo: 'owner/app', branch: 'main' }] } },
      }));
      const proxy = await listenProxy(stores, { guard: true });
      try {
        const key = await stores.runKeys.issue('run/1', 60_000, 100);
        const denied = await getBundle(proxy.port, key, 'owner/lib', 'main');
        assert.equal(denied.status, 403);
        assert.match(denied.body.toString(), /not granted/);
        assert.equal(proxy.calls(), 0);
        const allowed = await getBundle(proxy.port, key, 'owner/app', 'main');
        assert.equal(allowed.status, 200);
        assert.equal(proxy.calls(), 1);
        assert.equal((await stores.bundleDownloads.listBundleDownloadsByRun('run/1')).length, 1);
        const wrongBranch = await getBundle(proxy.port, key, 'owner/app', 'dev');
        assert.equal(wrongBranch.status, 403);
        const listed = await fetch(`http://127.0.0.1:${proxy.port}/repos`, {
          headers: { authorization: `Bearer ${key}` },
        });
        assert.equal(listed.status, 200);
        const body = (await listed.json()) as { repos: Array<{ repo: string; bundleUrl: string }> };
        assert.equal(body.repos.length, 1);
        assert.equal(body.repos[0].bundleUrl, 'http://orch/bundle/owner/app/main');
      } finally {
        await proxy.close();
        await stores.close();
      }
    },
  );
});

test('a run with no repository list may download readable repos only, and the switch off does not check a list', async () => {
  await withEnv({ GIT_ALLOWED_REPOS: 'owner/app', GIT_READABLE_REPOS: 'owner/lib', REPO_ACCESS_ENABLED: undefined }, async () => {
    const stores = createMemoryOrchestratorStores();
    await stores.runs.register({
      runId: 'run/old',
      trigger: 'automatic',
      initiator: null,
      verified: false,
      upstreams: [],
      maxTokens: 100,
      ttlMs: 60_000,
    });
    assert.equal((await stores.runs.find('run/old'))?.extra.repos, undefined);
    const record = await stores.runs.find('run/old');
    assert.equal(bundleDenial(record, 'owner/app', 'main'), undefined);
    assert.match(bundleDenial(record, 'owner/secret', 'main') ?? '', /not allowed/);
    const guarded = await listenProxy(stores, { guard: true });
    const open = await listenProxy(stores, { guard: false });
    try {
      const key = await stores.runKeys.issue('run/old', 60_000, 100);
      const target = await getBundle(guarded.port, key, 'owner/app', 'main');
      assert.equal(target.status, 200);
      assert.equal(guarded.calls(), 1);
      const other = await getBundle(guarded.port, key, 'owner/secret', 'main');
      assert.equal(other.status, 403);
      assert.equal(guarded.calls(), 1);
      const allowed = await getBundle(open.port, key, 'owner/app', 'main');
      assert.equal(allowed.status, 200);
      assert.equal(open.calls(), 1);
      assert.equal((await stores.bundleDownloads.listBundleDownloadsByRun('run/old')).length, 1);
      await stores.runs.lockRun('run/old', async current => ({
        result: true,
        update: { extra: { ...(current?.extra ?? {}), repos: [] } },
      }));
      const empty = await fetch(`http://127.0.0.1:${guarded.port}/repos`, {
        headers: { authorization: `Bearer ${key}` },
      });
      assert.equal(empty.status, 200);
      assert.deepEqual(await empty.json(), { repos: [] });
    } finally {
      await guarded.close();
      await open.close();
      await stores.close();
    }
  });
});

test('request_repo_access grants a readable repo, records the others, and approval is what allows the download', async () => {
  await withEnv(
    {
      GIT_ALLOWED_REPOS: 'owner/app',
      GIT_READABLE_REPOS: 'owner/lib',
      GIT_WRITABLE_REPOS: undefined,
      REPO_ACCESS_ENABLED: 'true',
      GIT_HOST: undefined,
    },
    async () => {
      const stores = createMemoryOrchestratorStores();
      const acts = orchestratorActivities(
        undefined,
        'http://orch/v1',
        undefined,
        undefined,
        undefined,
        {},
        { config: emptyMcpGatewayConfig(), publicUrl: 'http://orch/mcp' },
        stores.runs,
        undefined,
        { grants: stores.repoGrants, downloads: stores.bundleDownloads },
      );
      await stores.runs.register({
        runId: 'run/tool',
        trigger: 'user',
        initiator: 'alice',
        verified: true,
        upstreams: [],
        maxTokens: 100,
        ttlMs: 60_000,
      });
      await stores.runs.lockRun('run/tool', async record => ({ result: true, update: { extra: { ...(record?.extra ?? {}), repos: [] } } }));
      const readable = await requestRepoAccess(stores.runs, stores.repoGrants, {
        runId: 'run/tool',
        arguments: { repo: 'owner/lib', reason: 'need the helper' },
        secrets: [],
        now: Date.parse('2026-12-15T00:00:00.000Z'),
      });
      assert.equal(readable.isError, false);
      assert.equal(readable.outcome, 'success');
      assert.equal(readable.text, addedRepoMessage('owner/lib'));
      const again = await requestRepoAccess(stores.runs, stores.repoGrants, {
        runId: 'run/tool',
        arguments: { repo: 'owner/lib', branch: 'dev' },
        secrets: [],
        now: Date.parse('2026-12-15T00:00:01.000Z'),
      });
      assert.equal(again.text, alreadyAddedMessage('owner/lib'));
      const row = await stores.runs.find('run/tool');
      assert.deepEqual(row?.extra.repos, [{ repo: 'owner/lib', branch: 'main' }]);
      assert.deepEqual(row?.extra.reposAdded, [{ repo: 'owner/lib', branch: 'main' }]);
      const grants = await stores.repoGrants.listRepoGrantsByRun('run/tool');
      assert.equal(grants.length, 1);
      assert.equal(grants[0].requester, 'agent');
      assert.equal(grants[0].approver, 'allowlist');
      assert.equal(grants[0].decision, 'granted');
      assert.equal(grants[0].initiator, null);
      assert.equal(isWritable('owner/lib'), false);

      const pending = await requestRepoAccess(stores.runs, stores.repoGrants, {
        runId: 'run/tool',
        arguments: { repo: 'owner/other', branch: 'dev', reason: 'compare implementations' },
        secrets: [],
        now: Date.parse('2026-12-15T00:00:02.000Z'),
      });
      assert.equal(pending.outcome, 'blocked');
      assert.equal(pending.text, needsApprovalMessage('owner/other'));
      const duplicate = await requestRepoAccess(stores.runs, stores.repoGrants, {
        runId: 'run/tool',
        arguments: { repo: 'owner/other', branch: 'dev' },
        secrets: [],
        now: Date.parse('2026-12-15T00:00:03.000Z'),
      });
      assert.equal(duplicate.text, needsApprovalMessage('owner/other'));
      const stored = readRepoAccessRecords((await stores.runs.find('run/tool'))?.extra);
      assert.equal(stored.length, 1);
      assert.equal(stored[0].status, 'pending');
      assert.equal(stored[0].kind, 'repo-access');

      const invalid = await requestRepoAccess(stores.runs, stores.repoGrants, {
        runId: 'run/tool',
        arguments: { repo: 'owner/other', branch: 'a..b' },
        secrets: [],
        now: Date.parse('2026-12-15T00:00:04.000Z'),
      });
      assert.equal(invalid.outcome, 'denied');
      assert.equal(readRepoAccessRecords((await stores.runs.find('run/tool'))?.extra).length, 1);

      const proxy = await listenProxy(stores, { guard: true });
      try {
        const key = await stores.runKeys.issue('run/tool', 60_000, 100);
        const before = await getBundle(proxy.port, key, 'owner/other', 'dev');
        assert.equal(before.status, 403);
        assert.equal(proxy.calls(), 0);
        const views = await acts.pendingWriteApprovals({ runId: 'run/tool' });
        assert.equal(views.repoAccess?.length, 1);
        await acts.decideWriteApprovals({
          runId: 'run/tool',
          ids: [],
          repoAccessIds: views.repoAccess!.map(item => item.id),
          decision: 'approve',
          answeredBy: 'user:erin',
        });
        const after = await getBundle(proxy.port, key, 'owner/other', 'dev');
        assert.equal(after.status, 200);
        assert.equal(isWritable('owner/other'), false);
        const decided = await stores.repoGrants.listRepoGrantsByRun('run/tool');
        const human = decided.find(item => item.repo === 'owner/other');
        assert.equal(human?.decision, 'granted');
        assert.equal(human?.approver, 'user:erin');
        assert.equal(human?.requester, 'agent');
        const repos = (await stores.runs.find('run/tool'))?.extra.repos as Array<{ repo: string }>;
        assert.equal(repos.some(item => item.repo === 'owner/other'), true);
        assert.equal((await stores.bundleDownloads.listBundleDownloadsByRun('run/tool')).some(item => item.repo === 'owner/other'), true);
      } finally {
        await proxy.close();
      }

      const root = mkdtempSync(join(tmpdir(), 'repo-access-push-'));
      try {
        const { bare, patch } = seedBare(root);
        await assert.rejects(
          pushPatch(
            { repo: 'owner/other', baseBranch: 'main', branch: 'code-agent/ws-1', patch, title: 'no' },
            { host: localHost(bare), dir: join(root, 'orch') },
          ),
          /repo not allowed: owner\/other/,
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
      await stores.close();
    },
  );
});

test('a run without a repository list cannot use request_repo_access and keeps no list', async () => {
  await withEnv(
    { GIT_ALLOWED_REPOS: 'owner/app', GIT_READABLE_REPOS: 'owner/lib', REPO_ACCESS_ENABLED: 'true', GIT_HOST: undefined },
    async () => {
      const stores = createMemoryOrchestratorStores();
      try {
        await stores.runs.register({
          runId: 'run/legacy',
          trigger: 'automatic',
          initiator: null,
          verified: false,
          upstreams: [],
          maxTokens: 10,
          ttlMs: 60_000,
        });
        for (const repo of ['owner/lib', 'owner/other']) {
          const result = await requestRepoAccess(stores.runs, stores.repoGrants, {
            runId: 'run/legacy',
            arguments: { repo },
            secrets: [],
            now: 0,
          });
          assert.equal(result.outcome, 'denied');
          assert.equal(result.text, unsupportedRunMessage());
        }
        const row = await stores.runs.find('run/legacy');
        assert.equal(row?.extra.repos, undefined);
        assert.equal(row?.extra.reposAdded, undefined);
        assert.equal(row?.extra.writeApprovals, undefined);
        assert.equal((await stores.repoGrants.listRepoGrantsByRun('run/legacy')).length, 0);
      } finally {
        await stores.close();
      }
    },
  );
});

test('a rejected repository is not requested again and cannot be downloaded', async () => {
  await withEnv(
    { GIT_ALLOWED_REPOS: 'owner/app', GIT_READABLE_REPOS: undefined, REPO_ACCESS_ENABLED: 'true', GIT_HOST: undefined },
    async () => {
      const stores = createMemoryOrchestratorStores();
      const acts = orchestratorActivities(
        undefined,
        'http://orch/v1',
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        stores.runs,
        undefined,
        { grants: stores.repoGrants, downloads: stores.bundleDownloads },
      );
      await stores.runs.register({
        runId: 'run/no',
        trigger: 'automatic',
        initiator: null,
        verified: false,
        upstreams: [],
        maxTokens: 10,
        ttlMs: 60_000,
      });
      await stores.runs.lockRun('run/no', async record => ({ result: true, update: { extra: { ...(record?.extra ?? {}), repos: [] } } }));
      await requestRepoAccess(stores.runs, stores.repoGrants, {
        runId: 'run/no',
        arguments: { repo: 'owner/secret' },
        secrets: [],
        now: 1,
      });
      const pending = readRepoAccessRecords((await stores.runs.find('run/no'))?.extra);
      await acts.decideWriteApprovals({
        runId: 'run/no',
        ids: [],
        repoAccessIds: pending.map(item => item.id),
        decision: 'reject',
        reason: 'not this quarter',
        answeredBy: 'user:erin',
      });
      const again = await requestRepoAccess(stores.runs, stores.repoGrants, {
        runId: 'run/no',
        arguments: { repo: 'owner/secret', branch: 'dev' },
        secrets: [],
        now: 2,
      });
      assert.equal(again.outcome, 'denied');
      assert.equal(again.text, rejectedRepoMessage('owner/secret', 'not this quarter'));
      const rows = readRepoAccessRecords((await stores.runs.find('run/no'))?.extra);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].status, 'rejected');
      const audit = await stores.repoGrants.listRepoGrantsByRun('run/no');
      assert.equal(audit[0].decision, 'rejected');
      assert.equal(audit[0].approver, 'user:erin');
      assert.equal(audit[0].reason, 'not this quarter');
      const proxy = await listenProxy(stores, { guard: true });
      try {
        const key = await stores.runKeys.issue('run/no', 60_000, 100);
        // The rejection did not create a repository list, so nothing can be downloaded.
        const denied = await getBundle(proxy.port, key, 'owner/secret', 'main');
        assert.equal(denied.status, 403);
        assert.equal(proxy.calls(), 0);
      } finally {
        await proxy.close();
        await stores.close();
      }
    },
  );
});

test('pending repository requests are capped and a write update keeps them', async () => {
  await withEnv({ GIT_ALLOWED_REPOS: 'owner/app', REPO_ACCESS_ENABLED: 'true', GIT_HOST: undefined }, async () => {
    const stores = createMemoryOrchestratorStores();
    await stores.runs.register({
      runId: 'run/cap',
      trigger: 'automatic',
      initiator: null,
      verified: false,
      upstreams: [],
      maxTokens: 10,
      ttlMs: 60_000,
    });
      await stores.runs.lockRun('run/cap', async record => ({ result: true, update: { extra: { ...(record?.extra ?? {}), repos: [] } } }));
    for (let i = 0; i < 8; i += 1) {
      const result = await requestRepoAccess(stores.runs, stores.repoGrants, {
        runId: 'run/cap',
        arguments: { repo: `owner/r${i}` },
        secrets: ['rk-secret-value'],
        now: i,
      });
      assert.equal(result.outcome, 'blocked');
    }
    const capped = await requestRepoAccess(stores.runs, stores.repoGrants, {
      runId: 'run/cap',
      arguments: { repo: 'owner/overflow', reason: 'rk-secret-value please' },
      secrets: ['rk-secret-value'],
      now: 9,
    });
    assert.equal(capped.text, pendingRepoCapMessage());
    assert.equal(readRepoAccessRecords((await stores.runs.find('run/cap'))?.extra).length, 8);
    await findOrRecordWriteApproval(stores.runs, {
      runId: 'run/cap',
      upstream: 'docs',
      tool: 'publish',
      arguments: { title: 'n' },
      secrets: [],
      now: 10,
      id: 'w-cap',
    });
    const extra = (await stores.runs.find('run/cap'))?.extra;
    assert.equal(readWriteApprovals(extra).length, 1);
    assert.equal(readRepoAccessRecords(extra).length, 8);
    await stores.close();
  });
});

test('the first key records the target repository and a reissue does not reset it', async () => {
  await withEnv(
    { GIT_ALLOWED_REPOS: 'owner/app', REPO_ACCESS_ENABLED: 'on', GIT_HOST: undefined, GIT_READABLE_REPOS: undefined },
    async () => {
      const stores = createMemoryOrchestratorStores();
      const proxy = new LlmProxy({
        upstreamBaseUrl: 'http://127.0.0.1:9/v1',
        upstreamKey: 'llm',
        model: 'm',
        runKeyStore: stores.runKeys,
      });
      const mcp = { config: emptyMcpGatewayConfig(), publicUrl: 'http://orch/mcp' };
      const acts = orchestratorActivities(proxy, 'http://orch/v1', undefined, undefined, undefined, {}, mcp, stores.runs, undefined, {
        grants: stores.repoGrants,
        downloads: stores.bundleDownloads,
      });
      const first = await acts.issueRunKey({
        runId: 'run/new',
        ttlSeconds: 60,
        maxTokens: 100,
        mcp: { verified: true, requestedBy: 'alice' },
        repo: 'owner/app',
        branch: 'main',
      });
      assert.equal(first.mcpUrl, 'http://orch/mcp');
      assert.deepEqual((await stores.runs.find('run/new'))?.extra.repos, [{ repo: 'owner/app', branch: 'main' }]);
      await stores.runs.lockRun('run/new', async record => ({
        result: true,
        update: { extra: { ...(record?.extra ?? {}), repos: [{ repo: 'owner/app', branch: 'main' }, { repo: 'owner/lib', branch: 'dev' }] } },
      }));
      await acts.revokeRunKey({ runId: 'run/new' });
      const second = await acts.issueRunKey({
        runId: 'run/new',
        ttlSeconds: 60,
        maxTokens: 100,
        mcp: { verified: true, requestedBy: 'mallory' },
        repo: 'owner/app',
        branch: 'main',
      });
      assert.ok(second.mcpUrl);
      const repos = (await stores.runs.find('run/new'))?.extra.repos;
      assert.deepEqual(repos, [
        { repo: 'owner/app', branch: 'main' },
        { repo: 'owner/lib', branch: 'dev' },
      ]);
      const grants = await stores.repoGrants.listRepoGrantsByRun('run/new');
      assert.equal(grants.length, 1);
      assert.equal(grants[0].requester, 'dispatch');
      assert.equal(grants[0].approver, 'allowlist');
      assert.equal(grants[0].initiator, 'alice');
      await proxy.close();

      await withEnv({ REPO_ACCESS_ENABLED: undefined }, async () => {
        const off = await acts.issueRunKey({
          runId: 'run/off',
          ttlSeconds: 60,
          maxTokens: 100,
          mcp: { verified: false },
          repo: 'owner/app',
          branch: 'main',
        });
        assert.equal(off.mcpUrl, undefined);
        assert.equal((await stores.runs.find('run/off'))?.extra.repos, undefined);
      });

      await stores.runs.register({
        runId: 'run/inflight',
        trigger: 'automatic',
        initiator: null,
        verified: false,
        upstreams: [],
        maxTokens: 10,
        ttlMs: 60_000,
      });
      await stores.runs.accumulateUsage('run/inflight', 'old-key', 0);
      await acts.issueRunKey({
        runId: 'run/inflight',
        ttlSeconds: 60,
        maxTokens: 10,
        mcp: { verified: false },
        repo: 'owner/app',
        branch: 'main',
      });
      assert.equal((await stores.runs.find('run/inflight'))?.extra.repos, undefined);
      await stores.close();
    },
  );
});

test('the built-in tool is listed and logged when repository access is on', async () => {
  await withEnv(
    { REPO_ACCESS_ENABLED: 'yes', GIT_ALLOWED_REPOS: 'owner/app', GIT_HOST: undefined, GIT_READABLE_REPOS: undefined },
    async () => {
      const stores = createMemoryOrchestratorStores();
      const gateway = new McpGateway({
        config: emptyMcpGatewayConfig(),
        runs: runContextFromStore(stores.runs, stores.mcpRuns),
        calls: stores.mcpCalls,
        runStore: stores.runs,
        repoGrants: stores.repoGrants,
      });
      const proxy = new LlmProxy({
        upstreamBaseUrl: 'http://127.0.0.1:9/v1',
        upstreamKey: 'llm',
        model: 'm',
        runKeyStore: stores.runKeys,
        mcp: gateway,
      });
      const port = await proxy.listen(0, '127.0.0.1');
      const acts = orchestratorActivities(
        proxy,
        `http://127.0.0.1:${port}/v1`,
        undefined,
        undefined,
        undefined,
        {},
        { config: emptyMcpGatewayConfig(), publicUrl: `http://127.0.0.1:${port}/mcp` },
        stores.runs,
        undefined,
        { grants: stores.repoGrants, downloads: stores.bundleDownloads },
      );
      try {
        const issued = await acts.issueRunKey({
          runId: 'run/mcp',
          ttlSeconds: 60,
          maxTokens: 100,
          mcp: { verified: true, requestedBy: 'alice' },
          repo: 'owner/app',
          branch: 'main',
        });
        assert.ok(issued.mcpUrl);
        const listed = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            authorization: `Bearer ${issued.key}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        const tools = (await listed.json()) as { result: { tools: Array<{ name: string }> } };
        assert.deepEqual(tools.result.tools.map(tool => tool.name), ['request_repo_access']);
        const called = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            authorization: `Bearer ${issued.key}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'request_repo_access', arguments: { repo: 'owner/lib' } },
          }),
        });
        const body = (await called.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
        assert.equal(body.result.isError, true);
        assert.match(body.result.content[0].text, /needs approval/);
        const log = await stores.mcpCalls.listByRun('run/mcp');
        assert.equal(log[0].tool, 'request_repo_access');
        assert.equal(log[0].outcome, 'blocked');
        assert.equal(log[0].upstream, null);
      } finally {
        await proxy.close();
        await stores.close();
      }
    },
  );
});

test('a download audit failure does not fail the bundle response', async () => {
  const stores = createMemoryOrchestratorStores();
  await stores.runs.register({
    runId: 'run/audit',
    trigger: 'automatic',
    initiator: null,
    verified: false,
    upstreams: [],
    maxTokens: 10,
    ttlMs: 60_000,
  });
  await stores.runs.lockRun('run/audit', async record => ({
    result: true,
    update: { extra: { ...(record?.extra ?? {}), repos: [{ repo: 'owner/app', branch: 'main' }] } },
  }));
  const proxy = new LlmProxy({
    upstreamBaseUrl: 'http://127.0.0.1:9/v1',
    upstreamKey: 'llm',
    model: 'm',
    runKeyStore: stores.runKeys,
    bundle: async () => Buffer.from('ok'),
    repoAccess: {
      authorizeBundle: async () => undefined,
      recordDownload: async () => {
        throw new Error('audit down');
      },
      listRepos: async () => [],
    },
  });
  const port = await proxy.listen(0, '127.0.0.1');
  try {
    const key = await stores.runKeys.issue('run/audit', 60_000, 10);
    const res = await getBundle(port, key, 'owner/app', 'main');
    assert.equal(res.status, 200);
    assert.equal(res.body.toString(), 'ok');
  } finally {
    await proxy.close();
    await stores.close();
  }
});

test('matchesRepoPattern supports exact, single-level (*), and recursive (**) wildcards with strict guardrails', () => {
  // Exact paths
  assert.equal(matchesRepoPattern('owner/repo', 'owner/repo'), true);
  assert.equal(matchesRepoPattern('corp/sub/repo', 'corp/sub/repo'), true);
  assert.equal(matchesRepoPattern('corp-other/app', 'corp/app'), false);

  // Single-level wildcards (/*)
  assert.equal(matchesRepoPattern('my-org/app', 'my-org/*'), true);
  assert.equal(matchesRepoPattern('my-org/sub/app', 'my-org/*'), false);
  assert.equal(matchesRepoPattern('my-org-other/app', 'my-org/*'), false);
  assert.equal(matchesRepoPattern('corp/team/api', 'corp/team/*'), true);
  assert.equal(matchesRepoPattern('corp/team/sub/api', 'corp/team/*'), false);
  assert.equal(matchesRepoPattern('corp/team', 'corp/team/*'), false);
  assert.equal(matchesRepoPattern('corp/team-other/api', 'corp/team/*'), false);

  // Recursive wildcards (/**)
  assert.equal(matchesRepoPattern('corp/platform/api', 'corp/platform/**'), true);
  assert.equal(matchesRepoPattern('corp/platform/team-a/web', 'corp/platform/**'), true);
  assert.equal(matchesRepoPattern('corp/platform/a/b/c', 'corp/platform/**'), true);
  assert.equal(matchesRepoPattern('corp/platform', 'corp/platform/**'), false);
  assert.equal(matchesRepoPattern('corp/platform-other/api', 'corp/platform/**'), false);
  assert.equal(matchesRepoPattern('corp-other/app', 'corp/**'), false);

  // Bare wildcards, empty prefixes, middle/partial wildcards are always rejected
  for (const badPattern of [
    '',
    ' ',
    '*',
    '**',
    '/*',
    '/**',
    '/*/',
    'org/*/',
    'org/**/',
    'a/*/b',
    'a/**/b',
    'org/app-*',
    'org/*-app',
    'org/../*',
    'org//sub/*',
    'org',
  ]) {
    assert.equal(matchesRepoPattern('org/app', badPattern), false, `expected pattern "${badPattern}" to reject`);
    assert.equal(matchesRepoPattern('a/x/b', badPattern), false, `expected pattern "${badPattern}" to reject`);
    assert.equal(matchesRepoPattern('org/app-1', badPattern), false, `expected pattern "${badPattern}" to reject`);
  }

  // Invalid candidate repository paths are always rejected
  for (const badRepo of [
    '',
    'single',
    'my-org/../secret',
    'my-org/./app',
    'my-org//app',
    '/my-org/app',
    'my-org/app/',
    'my-org/*',
    'my-org/**',
    'my-org/app ',
  ]) {
    assert.equal(matchesRepoAllowlist(badRepo, ['my-org/*', 'my-org/**', badRepo]), false, `expected repo "${badRepo}" to reject`);
  }
});

test('wildcard patterns work across GIT_ALLOWED_REPOS, GIT_WRITABLE_REPOS, and GIT_READABLE_REPOS while blocking read-only pushes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'repo-access-wildcard-'));
  try {
    const { bare, patch } = seedBare(root);
    const host = localHost(bare);
    const dir = join(root, 'orch');
    await withEnv(
      {
        GIT_ALLOWED_REPOS: 'my-org/*,*',
        GIT_WRITABLE_REPOS: 'corp/platform/**',
        GIT_READABLE_REPOS: 'shared/libs/**,**,/*',
        GIT_HOST: undefined,
      },
      async () => {
        // isWritable / isReadable precedence with wildcards
        assert.equal(isWritable('my-org/app'), true);
        assert.equal(isWritable('corp/platform/team-a/web'), true);
        assert.equal(isWritable('shared/libs/core/utils'), false);
        assert.equal(isReadable('shared/libs/core/utils'), true);
        assert.equal(isReadable('other-org/app'), false);

        // Read-only wildcard allows bundle but rejects pushPatch as repo not writable
        const packed = await bundle('shared/libs/core/utils', 'main', { host, dir });
        assert.ok(packed.byteLength > 0);
        await assert.rejects(
          pushPatch(
            { repo: 'shared/libs/core/utils', baseBranch: 'main', branch: 'code-agent/ws-wc', patch, title: 'ro' },
            { host, dir },
          ),
          /repo not writable: shared\/libs\/core\/utils/,
        );

        // Writable wildcard allows pushPatch for matching repo
        const pushed = await pushPatch(
          { repo: 'my-org/app', baseBranch: 'main', branch: 'code-agent/ws-wc', patch, title: 'rw' },
          { host, dir },
        );
        assert.equal(pushed.files.includes('README.md'), true);

        // Too-deep path under single-level wildcard is rejected as repo not allowed
        await assert.rejects(
          bundle('my-org/sub/app', 'main', { host, dir }),
          /repo not allowed: my-org\/sub\/app/,
        );
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('request_repo_access auto-approves concrete repos matching a GIT_READABLE_REPOS wildcard pattern', async () => {
  await withEnv(
    {
      GIT_ALLOWED_REPOS: 'my-org/app',
      GIT_WRITABLE_REPOS: undefined,
      GIT_READABLE_REPOS: 'shared-org/*',
      REPO_ACCESS_ENABLED: 'true',
      GIT_HOST: undefined,
    },
    async () => {
      const stores = createMemoryOrchestratorStores();
      try {
        await stores.runs.register({
          runId: 'run/wc',
          trigger: 'automatic',
          initiator: 'alice',
          verified: true,
          upstreams: [],
          maxTokens: 100,
          ttlMs: 60_000,
        });
        await stores.runs.lockRun('run/wc', async record => ({
          result: true,
          update: { extra: { ...(record?.extra ?? {}), repos: [{ repo: 'my-org/app', branch: 'main' }] } },
        }));

        // Concrete repo matching GIT_READABLE_REPOS wildcard auto-grants read-only
        const granted = await requestRepoAccess(stores.runs, stores.repoGrants, {
          runId: 'run/wc',
          arguments: { repo: 'shared-org/sdk', branch: 'main', reason: 'read SDK types' },
          secrets: [],
          now: Date.now(),
        });
        assert.equal(granted.isError, false);
        assert.equal(granted.outcome, 'success');
        assert.equal(granted.text, addedRepoMessage('shared-org/sdk'));
        assert.equal(isWritable('shared-org/sdk'), false);

        // Requesting a literal wildcard string is rejected as invalid
        const badWildcard = await requestRepoAccess(stores.runs, stores.repoGrants, {
          runId: 'run/wc',
          arguments: { repo: 'shared-org/*' },
          secrets: [],
          now: Date.now(),
        });
        assert.equal(badWildcard.isError, true);
        assert.equal(badWildcard.outcome, 'denied');

        // Repo outside the wildcard still requires human approval
        const needsApproval = await requestRepoAccess(stores.runs, stores.repoGrants, {
          runId: 'run/wc',
          arguments: { repo: 'other-org/secret' },
          secrets: [],
          now: Date.now(),
        });
        assert.equal(needsApproval.isError, true);
        assert.equal(needsApproval.outcome, 'blocked');
        assert.equal(needsApproval.text, needsApprovalMessage('other-org/secret'));
      } finally {
        await stores.close();
      }
    },
  );
});

test('recordAllowedBundleBaseCommit stores keys without NUL characters for PostgreSQL jsonb compatibility', async () => {
  const stores = createMemoryOrchestratorStores();
  const sha = 'a'.repeat(40);
  try {
    const { recordAllowedBundleBaseCommit, authorizeBundleBaseCommit } = await import('./repoAccess');
    await recordAllowedBundleBaseCommit(stores.runs, 'run/base-commit', 'owner/app', 'playground/base', sha);
    const record = await stores.runs.find('run/base-commit', { includeExpired: true });
    assert.ok(record);
    assert.equal(JSON.stringify(record.extra).includes('\\u0000'), false);
    assert.equal(
      await authorizeBundleBaseCommit(stores.runs, 'run/base-commit', 'owner/app', 'playground/base', sha),
      undefined,
    );
    assert.match(
      (await authorizeBundleBaseCommit(stores.runs, 'run/base-commit', 'owner/app', 'playground/base', 'b'.repeat(40))) ?? '',
      /not allowed|does not match|mismatch|base/i,
    );
  } finally {
    await stores.close();
  }
});
