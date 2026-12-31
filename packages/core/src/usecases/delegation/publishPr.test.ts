import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { normalizeDelegationLimits, validateStepDefinition } from '../../domain/delegation/types';
import type { DelegationRuntime } from '../ports/workflowRuntime';
import type { DelegationDeps } from './delegationRun';
import { runDelegation } from './runDelegation';
import { PUBLISH_PR_PATCH } from './stepRunner';

const step = {
  id: 'fix',
  title: 'Fix the config',
  kind: 'agent' as const,
  instructions: 'work',
  repo: 'acme/app',
  baseBranch: 'main',
  verifyCommands: ['npm test'],
  publishPr: true,
};

const patchRef = { id: 'patch-1', bytes: 12, sha256: 'a'.repeat(64) };

type Scenario = { publishPr?: boolean; changed?: boolean; passed?: boolean; patched?: boolean };

async function runOneStep({ publishPr = true, changed = true, passed = true, patched = true }: Scenario = {}) {
  const pushes: Record<string, unknown>[] = [];
  const patches: string[] = [];
  // Cancelling a scope ends the step timer, the only thing that waits here.
  const timers: (() => void)[] = [];
  const scope = () => ({ run: <T>(fn: () => Promise<T>) => fn(), cancel: () => timers.splice(0).forEach(end => end()) });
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
      sourceFor: async () => ({}),
      issueRunKey: async () => ({ key: 'key', baseUrl: 'http://orchestrator.test/v1' }),
      revokeRunKey: async () => ({ usedTokens: 1 }),
      runToolCallCount: async () => ({ calls: 0 }),
      releaseWorkspaceLease: async () => {},
    },
    git: {
      pushAndOpenPR: async (args: Record<string, unknown>) => {
        pushes.push(args);
        return {
          branchUrl: 'https://git.test/branch',
          compareUrl: 'https://git.test/compare',
          changeUrl: 'https://git.test/pull/1',
          sha: 'abc',
          files: ['app.yaml'],
        };
      },
    },
    sandboxProvider: {
      create: async () => ({ id: 'sandbox', path: '/workspace' }),
      exec: async () => ({
        summary: 'edited',
        artifacts: [],
        prTitle: 'fix: config',
        ...(changed ? { patchRef } : {}),
      }),
      verify: async () => ({ passed, steps: [{ command: 'npm test', ok: passed }] }),
      kill: async () => {},
    },
    invokeTarget: async () => ({}),
  } as unknown as DelegationDeps;
  const runtime: DelegationRuntime = {
    now: () => 0,
    sleep: () => new Promise<void>((_resolve, reject) => timers.push(() => reject(new Error('cancelled')))),
    condition: async () => true,
    createScope: scope,
    nonCancellable: fn => fn(),
    isCancellation: () => false,
    patched: id => {
      patches.push(id);
      return id === PUBLISH_PR_PATCH ? patched : true;
    },
    setHandler: () => {},
    log: { info: () => {}, warn: () => {} },
  };
  const result = await runDelegation(
    {
      owner: 'user:default/alice',
      workspaceKey: 'alice',
      brief: { instructions: 'work' },
      quota: { exempt: true },
      steps: [{ ...step, publishPr }],
    },
    deps,
    runtime,
    { workflowId: 'wf', runId: '0f3c2a91-aaaa', taskQueue: 'queue' },
  );
  return { pushes, patches, outcome: result.steps[0] };
}

test('publishPr pushes the patch after the checks passed and reports the links', async () => {
  const { pushes, outcome } = await runOneStep();
  assert.equal(pushes.length, 1);
  assert.deepEqual(pushes[0], {
    repo: 'acme/app',
    baseBranch: 'main',
    branch: 'code-agent/alice-fix-0f3c2a91',
    patchRef,
    title: 'fix: config',
    summary: 'edited',
    verification: '- `npm test`: passed',
    workflowId: 'wf',
  });
  assert.equal(outcome.status, 'completed');
  assert.match(outcome.summary!, /PR\/MR: https:\/\/git\.test\/pull\/1/);
  assert.equal((outcome.output as { changeUrl?: string }).changeUrl, 'https://git.test/pull/1');
});

test('publishPr without changes completes the step and pushes nothing', async () => {
  const { pushes, outcome } = await runOneStep({ changed: false });
  assert.equal(pushes.length, 0);
  assert.equal(outcome.status, 'completed');
  assert.match(outcome.summary!, /No files changed/);
});

test('nothing is pushed when the checks fail, publishPr is off, or the history has no marker', async () => {
  const failed = await runOneStep({ passed: false });
  assert.equal(failed.pushes.length, 0);
  assert.equal(failed.outcome.status, 'failed');

  const off = await runOneStep({ publishPr: false });
  assert.equal(off.pushes.length, 0);
  assert.equal(off.patches.includes(PUBLISH_PR_PATCH), false);
  assert.equal(off.outcome.summary, 'edited');

  const old = await runOneStep({ patched: false });
  assert.equal(old.pushes.length, 0);
  assert.equal(old.outcome.summary, 'edited');
});

test('publishPr is only accepted for a coder step with a repository and a base branch', () => {
  const read = (extra: Record<string, unknown>) =>
    validateStepDefinition({ ...step, ...extra }, normalizeDelegationLimits());

  assert.equal((read({ prTitle: ' My title ' }) as { prTitle?: string }).prTitle, 'My title');
  assert.throws(() => read({ role: 'researcher' }), /requires role "coder"/);
  assert.throws(() => read({ repo: ' ' }), /requires repo and baseBranch/);
  assert.throws(() => read({ baseBranch: undefined }), /requires repo and baseBranch/);
});
