import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { sandboxConflictOf } from '../../domain/delegation/plan';
import { normalizeDelegationLimits, validateStepDefinition } from '../../domain/delegation/types';
import type { DelegationRuntime } from '../ports/workflowRuntime';
import type { DelegationDeps } from './delegationRun';
import { runDelegation, SANDBOX_BASE_BRANCH_PATCH, SANDBOX_CONFLICT_PATCH } from './runDelegation';
import { PUBLISH_PR_CHILD_PATCH, PUBLISH_PR_PATCH } from './stepRunner';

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
  /** With a verified delegation, `codeAgentWorkflow` runs the step with `publishPr` as a child. */
  verified?: boolean;
  /** What that child returns. */
  child?: Record<string, unknown>;
  /** What that child fails with. */
  childError?: Error;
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
  const execs: Record<string, unknown>[] = [];
  const creates: Record<string, unknown>[] = [];
  const children: { target: unknown; input: Record<string, any>; workflowId: string }[] = [];
  // Cancelling a scope ends the step timer, the only thing that waits here.
  const timers: (() => void)[] = [];
  const scope = () => ({ run: <T>(fn: () => Promise<T>) => fn(), cancel: () => timers.splice(0).forEach(end => end()) });
  const deps = {
    orchestrator: {
      verifyGrant: async () => ({ verified: scenario.verified ?? false }),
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
      create: async (input: Record<string, unknown>) => {
        creates.push(input);
        return { id: 'sandbox', path: '/workspace', sha: 'abc', sandboxQueue: 'queue-0' };
      },
      exec: async (_handle: unknown, input: Record<string, unknown>) => {
        execs.push(input);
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
    invokeTarget: async (target: unknown, input: Record<string, any>, { workflowId }: { workflowId: string }) => {
      children.push({ target, input, workflowId });
      if (scenario.childError) throw scenario.childError;
      return scenario.child ?? {};
    },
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
      const followed = [PUBLISH_PR_PATCH, PUBLISH_PR_CHILD_PATCH, SANDBOX_CONFLICT_PATCH, SANDBOX_BASE_BRANCH_PATCH];
      return followed.includes(id) ? patched : true;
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
  return { pushes, patches, askedFor, refused, execs, creates, children, outcome: result.steps[0], steps: result.steps, result };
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

const pushedChild = {
  summary: 'child edited',
  artifacts: [
    { name: 'change', description: 'https://git.test/pull/2' },
    { name: 'branch', description: 'https://git.test/branch' },
    { name: 'compare', description: 'https://git.test/compare' },
  ],
  usedTokens: 700,
  toolCalls: 3,
  inputTokens: 500,
  sessionId: 'ses_child',
};

const after = { ...research, id: 'after', repo: 'acme/app' };

test('a verified delegation runs publishPr as a child of codeAgentWorkflow in the sandbox of the chain', async () => {
  const { children, creates, execs, pushes, outcome, steps } = await runOneStep({
    verified: true,
    child: pushedChild,
    plan: [{ ...step, dod: 'The tests pass', prTitle: 'fix: the config' } as typeof step, after],
  });

  assert.equal(children.length, 1);
  const [{ target, input, workflowId }] = children;
  assert.deepEqual(target, {
    entityRef: 'codeAgentWorkflow',
    workflowType: 'codeAgentWorkflow',
    taskQueue: 'queue',
    passWorkspaceLease: true,
  });
  assert.equal(workflowId, 'wf/step-1-fix');
  const { spec, workspace, delegation, ...rest } = input;
  assert.deepEqual(rest, {
    role: 'coder',
    repo: 'acme/app',
    baseBranch: 'main',
    workspaceKey: 'alice',
    verifyCommands: ['npm test'],
    prTitle: 'fix: the config',
  });
  assert.match(spec, /^Fix the config\n\n## Delegation Brief/);
  assert.match(spec, /## Sandbox boundary/);
  assert.match(spec, /### Definition of Done\nThe tests pass/);
  assert.equal(workspace.leaseId, 'lease-1');
  assert.equal(workspace.existingHandle.path, '/workspace');
  assert.equal(delegation.requestedBy, 'user:default/alice');

  // The sandbox has the repository of the step, and only the step after the child runs an agent here.
  assert.equal(creates.length, 1);
  assert.equal(creates[0].repo, 'acme/app');
  assert.equal(execs.length, 1);
  assert.equal(execs[0].sessionId, 'ses_child');
  assert.equal(pushes.length, 0, 'the child pushes, not the delegation');

  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.summary, 'child edited');
  assert.equal(outcome.usedTokens, 700);
  assert.equal(outcome.inputTokens, 500);
  const output = outcome.output as Record<string, unknown>;
  assert.equal(output.changeUrl, 'https://git.test/pull/2');
  assert.equal(output.branchUrl, 'https://git.test/branch');
  assert.equal(output.compareUrl, 'https://git.test/compare');
  assert.equal(steps[1].status, 'completed');
});

test('a child that did not finish its work fails the publishPr step', async () => {
  for (const reason of ['human_answer_timeout', 'stopped', 'revision_limit']) {
    const { outcome } = await runOneStep({ verified: true, child: { summary: 'no push', artifacts: [], reason } });
    assert.equal(outcome.status, 'failed');
    assert.match(outcome.error!, new RegExp(`child workflow ended with ${reason}: no push`));
  }
});

test('the token limit of a publishPr child fails its step and does not end the chain', async () => {
  const childError = Object.assign(new Error('child failed'), { cause: { type: 'TokenLimitReached' } });
  const { steps, result } = await runOneStep({
    verified: true,
    childError,
    plan: [{ ...step }, { ...step, id: 'after', publishPr: false }],
  });
  assert.deepEqual(steps.map(item => item.status), ['failed', 'completed']);
  assert.notEqual(result.reason, 'token_budget_exceeded');
});

test('an unverified delegation, and a history without the marker, run publishPr in the delegation', async () => {
  const unverified = await runOneStep();
  assert.equal(unverified.children.length, 0);
  assert.equal(unverified.pushes.length, 1);
  assert.equal(unverified.patches.includes(PUBLISH_PR_CHILD_PATCH), false);

  const old = await runOneStep({ verified: true, patched: false });
  assert.equal(old.children.length, 0);
  assert.equal(old.execs.length, 1);
});
