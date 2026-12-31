import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { DelegationDeps } from '../../usecases/delegation/delegationRun';
import { runDelegation } from '../../usecases/delegation/runDelegation';
import { CHILD_REPOSITORY_PATCH } from '../../usecases/delegation/stepRunner';
import type { DelegationRuntime } from '../../usecases/ports/workflowRuntime';
import { LlmProxy } from '../http/orchestratorHttpServer';
import { authorizeBundleDownload } from '../repo-access/repoAccess';
import { MemoryRepoGrantStore, MemoryRunStore } from '../store-memory/memoryStores';
import { createRunKeyActivities } from './grantAndKey';

const MAX_TOKENS = 1000;
const RUN_ID = 'wf/run';
const TARGET = {
  entityRef: 'temporalworkflow:default/code-agent',
  workflowType: 'codeAgentWorkflow',
  taskQueue: 'queue',
  passWorkspaceLease: true,
};

const childStep = (input: Record<string, unknown>) => ({
  id: 'child',
  title: 'Child',
  kind: 'workflow' as const,
  entityRef: TARGET.entityRef,
  target: TARGET,
  input,
});
const agentStep = (id: string) => ({ id, title: id, kind: 'agent' as const, instructions: 'work', repo: 'acme/app', baseBranch: 'main' });

async function withRepoAccess(run: () => Promise<void>): Promise<void> {
  const values = { REPO_ACCESS_ENABLED: 'true', GIT_ALLOWED_REPOS: 'acme/app', GIT_HOST: '' };
  const saved = Object.keys(values).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, values);
  try {
    await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Runs a delegation with the real run key activities and memory stores. */
async function runPlan(
  steps: unknown[],
  { patched = true, ticket = false, createFails = false }: { patched?: boolean; ticket?: boolean; createFails?: boolean } = {},
) {
  const runs = new MemoryRunStore();
  const proxy = new LlmProxy({ upstreamBaseUrl: 'http://127.0.0.1:1/v1', upstreamKey: 'unused', model: 'test-model' });
  const keys = createRunKeyActivities({
    proxy,
    publicUrl: 'http://orchestrator.test/v1',
    runStore: runs,
    repoGrants: new MemoryRepoGrantStore(),
  });
  // A delegation with a ticket has its run row before the first step.
  if (ticket) {
    await runs.register({
      runId: RUN_ID,
      trigger: 'automatic',
      initiator: null,
      verified: false,
      upstreams: [],
      maxTokens: MAX_TOKENS,
      ttlMs: 3600_000,
    });
  }
  const issued: Parameters<typeof keys.issueRunKey>[0][] = [];
  const sources: { branch: string }[] = [];
  const sandboxes: Record<string, unknown>[] = [];
  const denials: (string | undefined)[] = [];
  let revoked = 0;
  const deps = {
    orchestrator: {
      verifyGrant: async () => ({ verified: false }),
      createWorkspace: async () => ({
        workspace: { id: 'ws-1' },
        lease: { leaseId: 'lease-1' },
        leaseHeartbeatMs: 30_000,
        leaseTtlMs: 120_000,
      }),
      heartbeatWorkspaceLease: async () => ({}),
      issueRunKey: async (args: Parameters<typeof keys.issueRunKey>[0]) => {
        issued.push(args);
        return keys.issueRunKey(args);
      },
      revokeRunKey: async (args: Parameters<typeof keys.revokeRunKey>[0]) => {
        revoked += 1;
        return keys.revokeRunKey(args);
      },
      sourceFor: async (args: { branch: string }) => {
        sources.push(args);
        return { bundleUrl: 'http://orchestrator.test/bundle' };
      },
      releaseWorkspaceLease: async () => {},
      runToolCallCount: async () => ({ calls: 0, bytes: 0 }),
    },
    sandboxProvider: {
      create: async (args: Record<string, unknown>) => {
        if (createFails) throw new Error('no sandbox');
        sandboxes.push(args);
        // The sandbox downloads its repository with the run key.
        if (args.bundleUrl) {
          denials.push(await authorizeBundleDownload(runs, RUN_ID, String(args.repo), sources.at(-1)!.branch));
        }
        return { id: 'sandbox', path: '/workspace' };
      },
      exec: async () => ({ summary: 'done', conclusion: 'done', artifacts: [], links: [], filesChanged: [] }),
      kill: async () => {},
    },
    invokeTarget: async () => ({}),
  } as unknown as DelegationDeps;
  // Cancelling a scope ends the lease renewals of the child, the only thing that sleeps for long.
  const timers: (() => void)[] = [];
  const runtime: DelegationRuntime = {
    now: () => 0,
    sleep: () => new Promise<void>((_resolve, reject) => timers.push(() => reject(new Error('cancelled')))),
    condition: async () => assert.fail('nothing to wait for in this test'),
    createScope: () => ({ run: <T>(fn: () => Promise<T>) => fn(), cancel: () => timers.splice(0).forEach(end => end()) }),
    nonCancellable: fn => fn(),
    isCancellation: () => false,
    patched: id => (id === CHILD_REPOSITORY_PATCH ? patched : true),
    setHandler: () => {},
    log: { info: () => {}, warn: () => {} },
  };
  const result = await runDelegation(
    {
      owner: 'user:default/alice',
      workspaceKey: 'alice',
      brief: { instructions: 'work' },
      quota: { exempt: true },
      limits: { maxTokens: MAX_TOKENS },
      steps: steps as never,
    },
    deps,
    runtime,
    { workflowId: 'wf', runId: 'run', taskQueue: 'queue' },
  );
  return { result, issued, sources, sandboxes, denials, revoked, runs };
}

test('a child with a repository gets a sandbox of that repository when no agent step ran before it', async () => {
  await withRepoAccess(async () => {
    for (const ticket of [false, true]) {
      const run = await runPlan([childStep({ repo: 'acme/app', baseBranch: 'main' }), agentStep('after')], { ticket });
      assert.deepEqual(run.result.steps.map(step => step.status), ['completed', 'completed'], JSON.stringify(run.result.steps));
      assert.equal(run.sandboxes.length, 1);
      assert.equal(run.sandboxes[0].repo, 'acme/app');
      assert.deepEqual(run.denials, [undefined]);
      // The later agent step keeps the budget and the repository list of the run.
      const record = await run.runs.find(RUN_ID, { includeExpired: true });
      assert.equal(record?.maxTokens, MAX_TOKENS);
      assert.deepEqual(record?.extra.repos, [{ repo: 'acme/app', branch: 'main' }]);
      assert.equal(run.issued[1].maxTokens, MAX_TOKENS);
    }

    const revise = await runPlan([childStep({ repo: 'acme/app', baseBranch: 'main', targetBranch: 'code-agent/fix' })]);
    assert.equal(revise.sandboxes[0].checkoutBranch, 'code-agent/fix');
    assert.equal(revise.sources[0].branch, 'code-agent/fix');
    assert.deepEqual(revise.denials, [undefined]);

    const research = await runPlan([
      childStep({ repo: 'acme/app', baseBranch: 'main', targetBranch: 'code-agent/fix', role: 'researcher' }),
    ]);
    assert.equal(research.sandboxes[0].checkoutBranch, undefined);
    assert.equal(research.sources[0].branch, 'main');
  });
});

test('a child without a repository and base branch, or in an older history, gets an empty sandbox', async () => {
  for (const { sandboxes, sources } of [
    await runPlan([childStep({})]),
    await runPlan([childStep({ repo: 'acme/app' })]),
    await runPlan([childStep({ repo: 'acme/app', baseBranch: 'main' })], { patched: false }),
  ]) {
    assert.equal(sandboxes[0].scratch, true);
    assert.equal(sources.length, 0);
  }
});

test('a child after an agent step shares its sandbox', async () => {
  const { sandboxes } = await runPlan([agentStep('first'), childStep({ repo: 'acme/app', baseBranch: 'main' })]);
  assert.equal(sandboxes.length, 1);
});

test('the key of the child sandbox is revoked when the sandbox cannot be created', async () => {
  const { result, issued, revoked } = await runPlan([childStep({ repo: 'acme/app', baseBranch: 'main' })], {
    createFails: true,
  });
  assert.equal(result.steps[0].status, 'failed');
  assert.equal(issued.length, 1);
  assert.equal(revoked, 1);
});
