import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { sandboxConflictOf } from '../../domain/delegation/plan';
import { normalizeDelegationLimits, validateStepDefinition } from '../../domain/delegation/types';
import type { DelegationRuntime } from '../ports/workflowRuntime';
import type { DelegationDeps } from './delegationRun';
import { runDelegation, SANDBOX_BASE_BRANCH_PATCH, SANDBOX_CONFLICT_PATCH } from './runDelegation';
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

type Scenario = {
  id?: string;
  publishPr?: boolean;
  changed?: boolean;
  passed?: boolean;
  patched?: boolean;
  /** Agent steps of the confirmed plan. Without them the plan is the one step. */
  plan?: Record<string, unknown>[];
  /** A step that the running agent adds. It is rejected when the delegation asks for approval. */
  adds?: Record<string, unknown>;
  /** Steps the running agent tries to add. Only the validator sees them. */
  tries?: Record<string, unknown>[];
};

async function runOneStep(scenario: Scenario = {}) {
  const { id = step.id, publishPr = true, changed = true, passed = true, patched = true, plan } = scenario;
  let { adds } = scenario;
  const refused: string[] = [];
  let checkAdd: ((input: unknown) => void) | undefined;
  const handlers = new Map<string, (input?: unknown) => any>();
  const askedFor: string[] = [];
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
      exec: async () => {
        if (adds) handlers.get('addStep')!({ step: adds });
        adds = undefined;
        for (const added of scenario.tries ?? []) {
          try {
            checkAdd!({ step: added });
            refused.push('');
          } catch (error) {
            refused.push((error as Error).message);
          }
        }
        return { summary: 'edited', artifacts: [], prTitle: 'fix: config', ...(changed ? { patchRef } : {}) };
      },
      verify: async () => ({ passed, steps: [{ command: 'npm test', ok: passed }] }),
      kill: async () => {},
    },
    invokeTarget: async () => ({}),
  } as unknown as DelegationDeps;
  const runtime: DelegationRuntime = {
    now: () => 0,
    sleep: () => new Promise<void>((_resolve, reject) => timers.push(() => reject(new Error('cancelled')))),
    condition: async () => {
      const { stepId } = handlers.get('delegationStatus')!().waitingForApproval;
      askedFor.push(stepId);
      handlers.get('approveStep')!({ stepId, decision: 'reject' });
      return true;
    },
    createScope: scope,
    nonCancellable: fn => fn(),
    isCancellation: () => false,
    patched: id => {
      patches.push(id);
      return [PUBLISH_PR_PATCH, SANDBOX_CONFLICT_PATCH, SANDBOX_BASE_BRANCH_PATCH].includes(id) ? patched : true;
    },
    setHandler: (def, handler, options) => {
      if (def.name === 'addStep') checkAdd = options?.validator as never;
      handlers.set(def.name, handler as never);
    },
    log: { info: () => {}, warn: () => {} },
  };
  const result = await runDelegation(
    {
      owner: 'user:default/alice',
      workspaceKey: 'alice',
      brief: { instructions: 'work' },
      quota: { exempt: true },
      steps: (plan as (typeof step)[] | undefined) ?? [{ ...step, id, publishPr }],
    },
    deps,
    runtime,
    { workflowId: 'wf', runId: '0f3c2a91-aaaa', taskQueue: 'queue' },
  );
  return { pushes, patches, askedFor, refused, outcome: result.steps[0], steps: result.steps };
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

test('an added step with publishPr waits for approval, and an added step without it does not', async () => {
  const added = { ...step, id: 'more', dod: 'Done', entityRef: 'component:default/app' };

  const published = await runOneStep({ publishPr: false, adds: added });
  assert.deepEqual(published.askedFor, ['more']);
  assert.equal(published.steps[1].status, 'rejected');
  assert.equal(published.pushes.length, 0);

  const plain = await runOneStep({ publishPr: false, adds: { ...added, publishPr: false } });
  assert.deepEqual(plain.askedFor, []);
  assert.equal(plain.steps[1].status, 'completed');
});

test('a step id cannot make a ref name that Git refuses', async () => {
  for (const [id, branch] of [
    ['foo//bar', 'code-agent/alice-foo-bar-0f3c2a91'],
    ['foo/.bar', 'code-agent/alice-foo-.bar-0f3c2a91'],
    ['foo.lock/bar', 'code-agent/alice-foo.lock-bar-0f3c2a91'],
  ]) {
    const { pushes } = await runOneStep({ id });
    assert.equal(pushes[0].branch, branch);
  }
});

test('publishPr is only accepted for a coder step with a repository and a base branch', () => {
  const read = (extra: Record<string, unknown>) =>
    validateStepDefinition({ ...step, ...extra }, normalizeDelegationLimits());

  assert.equal((read({ prTitle: ' My title ' }) as { prTitle?: string }).prTitle, 'My title');
  assert.throws(() => read({ role: 'researcher' }), /requires role "coder"/);
  assert.throws(() => read({ repo: ' ' }), /requires repo and baseBranch/);
  assert.throws(() => read({ baseBranch: undefined }), /requires repo and baseBranch/);
});

const research = { ...step, id: 'look', role: 'researcher' as const, publishPr: false, verifyCommands: [] };

test('a plan whose agent steps cannot share the sandbox is refused', async () => {
  const cases: [Record<string, unknown>[], RegExp][] = [
    [[{ ...research, repo: 'acme/other' }, step], /more than one repo/],
    [[{ ...research, repo: undefined }, step], /requires repo on every agent step before it/],
    [[step, { ...step, id: 'again' }], /only one agent step with publishPr/],
  ];
  for (const [plan, message] of cases) await assert.rejects(runOneStep({ plan }), message);
});

test('one repo for research then publishPr runs, and a history without the marker is not refused', async () => {
  const { pushes, patches } = await runOneStep({ plan: [research, step] });
  assert.equal(pushes.length, 1);
  assert.equal(patches.includes(SANDBOX_CONFLICT_PATCH), false);

  const old = await runOneStep({ patched: false, plan: [{ ...research, repo: 'acme/other' }, step] });
  assert.deepEqual(
    old.steps.map(outcome => outcome.status),
    ['completed', 'completed'],
  );
});

test('a plan needs one base branch for the sandbox', async () => {
  const look = { ...research, repo: 'acme/app' };
  const cases: [Record<string, unknown>[], RegExp][] = [
    [[{ ...look, baseBranch: 'release-1' }, step], /more than one baseBranch/],
    [[{ ...look, baseBranch: undefined }, step], /"look" with repo requires baseBranch/],
  ];
  for (const [plan, message] of cases) await assert.rejects(runOneStep({ plan }), message);

  const old = await runOneStep({ patched: false, plan: [{ ...look, baseBranch: 'release-1' }, step] });
  assert.equal(old.steps.length, 2);
});

test('a reused workspace without repo and a plan of workflow steps are not refused', () => {
  const read = (extra: Record<string, unknown>) =>
    validateStepDefinition(extra as never, normalizeDelegationLimits());
  const reuse = read({ ...research, repo: undefined, baseBranch: undefined });
  const workflow = read({ id: 'run', title: 'Run', kind: 'workflow', entityRef: 'temporalworkflow:default/deploy', target: { workflowType: 'deploy', taskQueue: 'queue' }, input: {} });

  assert.equal(sandboxConflictOf([reuse]), undefined);
  assert.equal(sandboxConflictOf([workflow, { ...workflow, id: 'again' }]), undefined);
});

test('a step that cannot share the sandbox cannot be added', async () => {
  const added = { ...step, id: 'more', dod: 'Done', entityRef: 'component:default/app', publishPr: false };

  const { refused, steps } = await runOneStep({
    tries: [
      { ...added, repo: 'acme/other' },
      { ...added, baseBranch: 'release-1' },
      { ...added, publishPr: true },
      added,
    ],
  });
  assert.match(refused[0], /more than one repo/);
  assert.match(refused[1], /more than one baseBranch/);
  assert.match(refused[2], /only one agent step with publishPr/);
  assert.equal(refused[3], '');
  assert.equal(steps.length, 1);
});
