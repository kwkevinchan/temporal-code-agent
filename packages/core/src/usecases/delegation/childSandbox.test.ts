import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { DelegationRuntime } from '../ports/workflowRuntime';
import type { DelegationDeps } from './delegationRun';
import { runDelegation } from './runDelegation';
import { CHILD_REPOSITORY_PATCH } from './stepRunner';

/** Runs a plan whose first step is a child workflow that shares the workspace. */
async function runChildFirst(childInput: Record<string, unknown>, patched = true) {
  const keys: Record<string, unknown>[] = [];
  const sources: Record<string, unknown>[] = [];
  const sandboxes: Record<string, unknown>[] = [];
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
      issueRunKey: async (args: Record<string, unknown>) => {
        keys.push(args);
        return { key: 'key', baseUrl: 'http://orchestrator.test/v1' };
      },
      revokeRunKey: async () => ({ usedTokens: 0 }),
      sourceFor: async (args: Record<string, unknown>) => {
        sources.push(args);
        return { bundleUrl: 'http://orchestrator.test/bundle' };
      },
      releaseWorkspaceLease: async () => {},
    },
    sandboxProvider: {
      create: async (args: Record<string, unknown>) => {
        sandboxes.push(args);
        return { id: 'sandbox', path: '/workspace' };
      },
      kill: async () => {},
    },
    invokeTarget: async () => ({}),
  } as unknown as DelegationDeps;
  // Cancelling a scope ends the lease renewals of the child, the only thing that sleeps here.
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
      steps: [
        {
          id: 'child',
          title: 'Child',
          kind: 'workflow',
          entityRef: 'temporalworkflow:default/code-agent',
          target: {
            entityRef: 'temporalworkflow:default/code-agent',
            workflowType: 'codeAgentWorkflow',
            taskQueue: 'queue',
            passWorkspaceLease: true,
          },
          input: childInput,
        },
      ],
    },
    deps,
    runtime,
    { workflowId: 'wf', runId: 'run', taskQueue: 'queue' },
  );
  assert.equal(result.steps[0].status, 'completed');
  return { keys, sources, sandboxes };
}

test('a child with a repository gets a sandbox of that repository when no agent step ran before it', async () => {
  const { keys, sources, sandboxes } = await runChildFirst({ repo: 'acme/app', baseBranch: 'main' });
  assert.equal(sandboxes[0].scratch, false);
  assert.equal(sandboxes[0].repo, 'acme/app');
  assert.equal(sandboxes[0].bundleUrl, 'http://orchestrator.test/bundle');
  assert.equal(sources[0].branch, 'main');
  assert.deepEqual([keys[0].repo, keys[0].branch, keys[0].maxTokens], ['acme/app', 'main', 0]);

  const revise = await runChildFirst({ repo: 'acme/app', baseBranch: 'main', targetBranch: 'code-agent/fix' });
  assert.equal(revise.sandboxes[0].checkoutBranch, 'code-agent/fix');
  assert.equal(revise.sources[0].branch, 'code-agent/fix');
});

test('a child without a repository, or in an older history, still gets an empty sandbox', async () => {
  for (const { sandboxes, sources } of [
    await runChildFirst({}),
    await runChildFirst({ repo: 'acme/app', baseBranch: 'main' }, false),
  ]) {
    assert.equal(sandboxes[0].scratch, true);
    assert.equal(sources.length, 0);
  }
});
