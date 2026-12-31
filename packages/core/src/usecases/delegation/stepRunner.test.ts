import { strict as assert } from 'node:assert';
import { AsyncLocalStorage } from 'node:async_hooks';
import { test } from 'node:test';
import type { CancelScope, DelegationRuntime } from '../ports/workflowRuntime';
import { AGENT_STEP_LIMITS_PATCH, type DelegationDeps } from './delegationRun';
import { formatStepError, runDelegation } from './runDelegation';
import { BILL_ONCE_PATCH } from './stepRunner';

class Cancelled extends Error {}

/** Cancels the activities and timers that were started inside it, like a Temporal scope. */
class FakeScope implements CancelScope {
  static readonly current = new AsyncLocalStorage<FakeScope | undefined>();
  cancelledBy?: unknown;
  private readonly listeners: ((error: unknown) => void)[] = [];

  constructor(parent = FakeScope.current.getStore()) {
    parent?.onCancel(error => this.cancel(error));
  }

  run<T>(fn: () => Promise<T>): Promise<T> {
    return FakeScope.current.run(this, fn);
  }

  cancel(error: unknown = new Cancelled('scope cancelled')): void {
    if (this.cancelledBy) return;
    this.cancelledBy = error;
    this.listeners.forEach(listener => listener(error));
  }

  onCancel(listener: (error: unknown) => void): void {
    if (this.cancelledBy) listener(this.cancelledBy);
    else this.listeners.push(listener);
  }
}

/** Rejects when the current scope is cancelled first. */
function cancellable<T>(work: Promise<T>): Promise<T> {
  const scope = FakeScope.current.getStore();
  return new Promise((resolve, reject) => {
    scope?.onCancel(reject);
    work.then(resolve, reject);
  });
}

type Billing = 'revokeRunKey' | 'runToolCallCount';
type Interruption = 'stop' | 'timeout';
type Scenario = {
  patched: boolean;
  /** Happens while the first call of this activity runs. */
  interrupt?: { during: Billing; by: Interruption };
  /** How many calls of each activity fail. */
  failures?: Partial<Record<Billing, number>>;
};

const USED_TOKENS = 30;
const TOOL_CALLS = 2;

async function runOneStep({ patched, interrupt, failures = {} }: Scenario) {
  const calls: string[] = [];
  const patches: string[] = [];
  const handlers = new Map<string, (input: unknown) => unknown>();
  const timers: (() => void)[] = [];
  const interruptions: Record<Interruption, () => void> = {
    stop: () => void handlers.get('stopDelegation')!({ reason: 'enough' }),
    timeout: () => timers.forEach(fire => fire()),
  };

  const activity =
    <T>(name: string, result: T) =>
    async (): Promise<T> => {
      calls.push(name);
      const attempt = calls.filter(call => call === name).length;
      return cancellable(
        (async () => {
          await new Promise(resolve => setImmediate(resolve));
          if (interrupt?.during === name && attempt === 1) {
            interruptions[interrupt.by]();
            await new Promise(resolve => setImmediate(resolve));
          }
          if (attempt <= (failures[name as Billing] ?? 0)) throw new Error(`${name} failed`);
          return result;
        })(),
      );
    };

  const lease = {
    workspace: { id: 'ws-1' },
    lease: { leaseId: 'lease-1' },
    leaseHeartbeatMs: 30_000,
    leaseTtlMs: 120_000,
    maxSnapshotBytes: 1,
  };
  const deps = {
    orchestrator: {
      verifyGrant: activity('verifyGrant', { verified: false }),
      createWorkspace: activity('createWorkspace', lease),
      heartbeatWorkspaceLease: activity('heartbeatWorkspaceLease', {}),
      issueRunKey: activity('issueRunKey', { key: 'key', baseUrl: 'http://orchestrator.test/v1' }),
      revokeRunKey: activity('revokeRunKey', { usedTokens: USED_TOKENS }),
      runToolCallCount: activity('runToolCallCount', { calls: TOOL_CALLS, bytes: 0 }),
      releaseWorkspaceLease: activity('releaseWorkspaceLease', {}),
    },
    sandboxProvider: {
      create: activity('create', { id: 'sandbox', path: '/workspace' }),
      exec: activity('exec', { summary: 'done', artifacts: [] }),
      kill: activity('kill', undefined),
    },
    invokeTarget: async () => assert.fail('no workflow step in this test'),
  } as unknown as DelegationDeps;
  const runtime: DelegationRuntime = {
    patched: id => {
      patches.push(id);
      return patched;
    },
    setHandler: (def, handler) => void handlers.set(def.name, handler as never),
    condition: async () => assert.fail('nothing to wait for in this test'),
    sleep: () => cancellable(new Promise<void>(resolve => timers.push(resolve))),
    now: () => 1_000,
    log: { info: () => {}, warn: () => {} },
    createScope: () => new FakeScope(),
    nonCancellable: fn => FakeScope.current.run(undefined, fn),
    isCancellation: error => error instanceof Cancelled,
  };

  const input = {
    owner: 'user:default/alice',
    workspaceKey: 'alice',
    brief: { instructions: 'work' },
    quota: { exempt: true },
    steps: [{ id: 's1', title: 'Step', kind: 'agent' as const, instructions: 'work' }],
  };
  const info = { workflowId: 'wf', runId: 'run', taskQueue: 'queue' };
  const result = await runDelegation(input, deps, runtime, info);
  const billing = calls.filter(call => call === 'revokeRunKey' || call === 'runToolCallCount');
  return { billing, patches, result };
}

const REVOKE = 'revokeRunKey';
const COUNT = 'runToolCallCount';

/** `now` is the order with the patch. `before` is the order that a delegation without the marker must keep. */
const cases: {
  name: string;
  scenario: Omit<Scenario, 'patched'>;
  now: string[];
  before: string[];
  status: string;
  reason?: string;
  steps: { status: string; error?: string }[];
}[] = [
  {
    name: 'nothing interrupts the billing',
    scenario: {},
    now: [REVOKE, COUNT],
    before: [REVOKE, COUNT],
    status: 'completed',
    steps: [{ status: 'completed' }],
  },
  {
    name: 'a stop arrives while the run key is revoked',
    scenario: { interrupt: { during: REVOKE, by: 'stop' } },
    now: [REVOKE, COUNT],
    before: [REVOKE, REVOKE, COUNT],
    status: 'stopped',
    reason: 'enough',
    steps: [],
  },
  {
    name: 'a stop arrives while the tool calls are counted',
    scenario: { interrupt: { during: COUNT, by: 'stop' } },
    now: [REVOKE, COUNT],
    before: [REVOKE, COUNT, REVOKE, COUNT],
    status: 'stopped',
    reason: 'enough',
    steps: [],
  },
  {
    name: 'the execution time ends while the run key is revoked',
    scenario: { interrupt: { during: REVOKE, by: 'timeout' } },
    now: [REVOKE, COUNT],
    before: [REVOKE, REVOKE, COUNT],
    status: 'timed_out',
    reason: 'execution_timeout',
    steps: [{ status: 'failed', error: 'execution timeout reached' }],
  },
  {
    name: 'the execution time ends while the tool calls are counted',
    scenario: { interrupt: { during: COUNT, by: 'timeout' } },
    now: [REVOKE, COUNT],
    before: [REVOKE, COUNT, REVOKE, COUNT],
    status: 'timed_out',
    reason: 'execution_timeout',
    steps: [{ status: 'failed', error: 'execution timeout reached' }],
  },
  {
    name: 'the tool-call count fails',
    scenario: { failures: { runToolCallCount: 1 } },
    now: [REVOKE, COUNT, COUNT],
    before: [REVOKE, COUNT, REVOKE, COUNT],
    status: 'failed',
    reason: 'step_failed',
    steps: [{ status: 'failed', error: 'runToolCallCount failed' }],
  },
  {
    name: 'the revocation fails',
    scenario: { failures: { revokeRunKey: 1 } },
    now: [REVOKE, REVOKE, COUNT],
    before: [REVOKE, REVOKE, COUNT],
    status: 'failed',
    reason: 'step_failed',
    steps: [{ status: 'failed', error: 'revokeRunKey failed' }],
  },
  {
    name: 'a stop arrives and then the revocation fails',
    scenario: { interrupt: { during: REVOKE, by: 'stop' }, failures: { revokeRunKey: 1 } },
    now: [REVOKE, REVOKE, COUNT],
    before: [REVOKE, REVOKE, COUNT],
    status: 'stopped',
    reason: 'enough',
    steps: [],
  },
];

for (const { name, scenario, now, before, status, reason, steps } of cases) {
  for (const patched of [true, false]) {
    test(`billing ${patched ? 'with' : 'without'} the patch: ${name}`, async () => {
      const { billing, patches, result } = await runOneStep({ ...scenario, patched });
      assert.deepEqual(billing, patched ? now : before);
      assert.deepEqual(patches, [AGENT_STEP_LIMITS_PATCH, BILL_ONCE_PATCH]);
      assert.equal(result.status, status);
      assert.equal(result.reason, reason);
      assert.deepEqual(
        result.steps.map(step => ({ status: step.status, ...(step.error ? { error: step.error } : {}) })),
        steps,
      );
      assert.equal(result.usedTokens, USED_TOKENS);
      assert.equal(result.toolCalls, TOOL_CALLS);
    });
  }
}

test('a step failing after hitting the token budget reports token_budget_exceeded', async () => {
  const lease = {
    workspace: { id: 'ws-1' },
    lease: { leaseId: 'lease-1' },
    leaseHeartbeatMs: 30_000,
    leaseTtlMs: 120_000,
    maxSnapshotBytes: 1,
  };
  const runWith = async ({ maxTokens, usedTokens, execError }: { maxTokens: number; usedTokens: number; execError: Error }) => {
    const deps = {
      orchestrator: {
        verifyGrant: async () => ({ verified: false }),
        createWorkspace: async () => lease,
        heartbeatWorkspaceLease: async () => ({}),
        issueRunKey: async () => ({ key: 'key', baseUrl: 'http://orchestrator.test/v1' }),
        revokeRunKey: async () => ({ usedTokens }),
        runToolCallCount: async () => ({ calls: 1 }),
        commitWorkspaceSnapshot: async () => ({}),
        releaseWorkspaceLease: async () => {},
        sourceFor: async () => ({}),
        deliverDelegationResult: async () => ({ delivered: true }),
      },
      sandboxProvider: {
        create: async () => ({ id: 'sandbox', path: '/workspace' }),
        exec: async () => {
          throw execError;
        },
        kill: async () => undefined,
      },
      invokeTarget: async () => ({}),
    } as unknown as DelegationDeps;
    const runtime: DelegationRuntime = {
      now: () => 0,
      sleep: () => cancellable(new Promise(() => {})),
      condition: async () => true,
      createScope: () => new FakeScope(),
      nonCancellable: fn => fn(),
      isCancellation: error => error instanceof Cancelled,
      patched: () => true,
      setHandler: () => {},
      log: { info: () => {}, warn: () => {} },
    };
    return runDelegation(
      {
        owner: 'user:default/alice',
        workspaceKey: 'ws-budget',
        brief: { instructions: 'work' },
        quota: { exempt: true },
        limits: { maxTokens },
        steps: [{ id: 's1', title: 'Step 1', kind: 'agent', instructions: 'run' }],
      },
      deps,
      runtime,
      { workflowId: 'wf-budget', runId: 'run-budget', taskQueue: 'q' },
    );
  };

  // Case 1: billed usage exceeds maxTokens when an agent step fails
  const over = await runWith({
    maxTokens: 3000,
    usedTokens: 7393,
    execError: Object.assign(new Error('token limit of 3000 reached for this run'), { type: 'TokenLimitReached' }),
  });
  assert.equal(over.status, 'failed');
  assert.equal(over.reason, 'token_budget_exceeded');
  assert.match(over.summary, /token_budget_exceeded/);

  // Case 2: wrapped cause carries type TokenLimitReached even if billed tokens stayed below maxTokens
  const byType = await runWith({
    maxTokens: 3000,
    usedTokens: 2500,
    execError: Object.assign(new Error('Activity task failed'), {
      cause: Object.assign(new Error('token limit of 3000 reached for this run'), { type: 'TokenLimitReached' }),
    }),
  });
  assert.equal(byType.status, 'failed');
  assert.equal(byType.reason, 'token_budget_exceeded');
  assert.match(byType.summary, /token_budget_exceeded/);

  // Case 3: arbitrary error text containing "token limit of ... reached" without TokenLimitReached type is NOT misclassified
  const textOnly = await runWith({
    maxTokens: 3000,
    usedTokens: 500,
    execError: new Error('verify failed: expected "token limit of 1000 reached" in test output'),
  });
  assert.equal(textOnly.status, 'failed');
  assert.equal(textOnly.reason, 'step_failed');
});

test('a workflow step hitting its own token limit does not fail the delegation as token_budget_exceeded', async () => {
  const lease = {
    workspace: { id: 'ws-1' },
    lease: { leaseId: 'lease-1' },
    leaseHeartbeatMs: 30_000,
    leaseTtlMs: 120_000,
    maxSnapshotBytes: 1,
  };
  let agentRan = false;
  const deps = {
    orchestrator: {
      verifyGrant: async () => ({ verified: false }),
      createWorkspace: async () => lease,
      heartbeatWorkspaceLease: async () => ({}),
      issueRunKey: async () => ({ key: 'key', baseUrl: 'http://orchestrator.test/v1' }),
      revokeRunKey: async () => ({ usedTokens: 100 }),
      runToolCallCount: async () => ({ calls: 1 }),
      commitWorkspaceSnapshot: async () => ({}),
      releaseWorkspaceLease: async () => {},
      sourceFor: async () => ({}),
      deliverDelegationResult: async () => ({ delivered: true }),
    },
    sandboxProvider: {
      create: async () => ({ id: 'sandbox', path: '/workspace' }),
      exec: async () => {
        agentRan = true;
        return { summary: 'step 2 done', artifacts: [] };
      },
      kill: async () => undefined,
    },
    invokeTarget: async () => {
      throw Object.assign(new Error('Child Workflow execution failed'), {
        cause: Object.assign(new Error('token limit of 200000 reached for this run'), { type: 'TokenLimitReached' }),
      });
    },
  } as unknown as DelegationDeps;
  const runtime: DelegationRuntime = {
    now: () => 0,
    sleep: () => cancellable(new Promise(() => {})),
    condition: async () => true,
    createScope: () => new FakeScope(),
    nonCancellable: fn => fn(),
    isCancellation: error => error instanceof Cancelled,
    patched: () => true,
    setHandler: () => {},
    log: { info: () => {}, warn: () => {} },
  };

  const result = await runDelegation(
    {
      owner: 'user:default/alice',
      workspaceKey: 'ws-child-limit',
      brief: { instructions: 'work' },
      quota: { exempt: true },
      limits: { maxTokens: 500_000 },
      steps: [
        {
          id: 's1',
          title: 'Child workflow',
          kind: 'workflow',
          entityRef: 'temporalworkflow:default/child',
          target: { entityRef: 'temporalworkflow:default/child', workflowType: 'childWf', taskQueue: 'child-q' },
          input: {},
        },
        { id: 's2', title: 'Agent step', kind: 'agent', instructions: 'continue' },
      ],
    },
    deps,
    runtime,
    { workflowId: 'wf-child-limit', runId: 'run-child-limit', taskQueue: 'q' },
  );

  assert.equal(agentRan, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.steps.length, 2);
  assert.equal(result.steps[0].status, 'failed');
  assert.equal(result.steps[1].status, 'completed');
});

test('the token counts of agent steps and child workflows are reported per step and as totals', async () => {
  const lease = {
    workspace: { id: 'ws-1' },
    lease: { leaseId: 'lease-1' },
    leaseHeartbeatMs: 30_000,
    leaseTtlMs: 120_000,
    maxSnapshotBytes: 1,
  };
  // The agent steps share one run, so each revoke returns the totals so far.
  const revokes = [
    { usedTokens: 100, inputTokens: 80, cachedInputTokens: 50 },
    { usedTokens: 250, inputTokens: 200, cachedInputTokens: 120 },
  ];
  const deps = {
    orchestrator: {
      verifyGrant: async () => ({ verified: false }),
      createWorkspace: async () => lease,
      heartbeatWorkspaceLease: async () => ({}),
      issueRunKey: async () => ({ key: 'key', baseUrl: 'http://orchestrator.test/v1' }),
      revokeRunKey: async () => revokes.shift(),
      runToolCallCount: async () => ({ calls: 0 }),
      commitWorkspaceSnapshot: async () => ({}),
      releaseWorkspaceLease: async () => {},
      sourceFor: async () => ({}),
    },
    sandboxProvider: {
      create: async () => ({ id: 'sandbox', path: '/workspace' }),
      exec: async () => ({ summary: 'done', artifacts: [] }),
      kill: async () => undefined,
    },
    invokeTarget: async () => ({ usedTokens: 10, inputTokens: 7, cacheWriteTokens: 3 }),
  } as unknown as DelegationDeps;
  const runtime: DelegationRuntime = {
    now: () => 0,
    sleep: () => cancellable(new Promise(() => {})),
    condition: async () => true,
    createScope: () => new FakeScope(),
    nonCancellable: fn => fn(),
    isCancellation: error => error instanceof Cancelled,
    patched: () => true,
    setHandler: () => {},
    log: { info: () => {}, warn: () => {} },
  };

  const result = await runDelegation(
    {
      owner: 'user:default/alice',
      workspaceKey: 'ws-detail',
      brief: { instructions: 'work' },
      quota: { exempt: true },
      steps: [
        { id: 's1', title: 'Agent', kind: 'agent', instructions: 'run' },
        { id: 's2', title: 'Agent again', kind: 'agent', instructions: 'run' },
        {
          id: 's3',
          title: 'Child workflow',
          kind: 'workflow',
          entityRef: 'temporalworkflow:default/child',
          target: { entityRef: 'temporalworkflow:default/child', workflowType: 'childWf', taskQueue: 'child-q' },
          input: {},
        },
      ],
    },
    deps,
    runtime,
    { workflowId: 'wf-detail', runId: 'run-detail', taskQueue: 'q' },
  );

  assert.deepEqual(
    result.steps.map(({ inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens }) => ({
      inputTokens,
      cachedInputTokens,
      cacheWriteTokens,
      outputTokens,
    })),
    [
      { inputTokens: 80, cachedInputTokens: 50, cacheWriteTokens: undefined, outputTokens: undefined },
      { inputTokens: 120, cachedInputTokens: 70, cacheWriteTokens: undefined, outputTokens: undefined },
      { inputTokens: 7, cachedInputTokens: undefined, cacheWriteTokens: 3, outputTokens: undefined },
    ],
  );
  assert.equal(result.inputTokens, 207);
  assert.equal(result.cachedInputTokens, 120);
  assert.equal(result.cacheWriteTokens, 3);
  assert.equal('outputTokens' in result, false);
});

test('step.error preserves the underlying cause message of a wrapped ActivityFailure', async () => {
  const lease = {
    workspace: { id: 'ws-1' },
    lease: { leaseId: 'lease-1' },
    leaseHeartbeatMs: 30_000,
    leaseTtlMs: 120_000,
    maxSnapshotBytes: 1,
  };
  const wrapped = Object.assign(new Error('Activity task failed'), {
    cause: new Error('No live sandbox workers found via Temporal DescribeTaskQueue or DNS "sandbox"'),
  });
  const deps = {
    orchestrator: {
      verifyGrant: async () => ({ verified: false }),
      createWorkspace: async () => lease,
      heartbeatWorkspaceLease: async () => ({}),
      issueRunKey: async () => ({ key: 'key', baseUrl: 'http://orchestrator.test/v1' }),
      revokeRunKey: async () => ({ usedTokens: 0 }),
      runToolCallCount: async () => ({ calls: 0 }),
      releaseWorkspaceLease: async () => {},
    },
    sandboxProvider: {
      create: async () => {
        throw wrapped;
      },
      exec: async () => assert.fail('should not reach exec'),
      kill: async () => undefined,
    },
    invokeTarget: async () => assert.fail('no workflow step'),
  } as unknown as DelegationDeps;
  const runtime: DelegationRuntime = {
    now: () => 0,
    sleep: () => cancellable(new Promise(() => {})),
    condition: async () => true,
    createScope: () => new FakeScope(),
    nonCancellable: fn => fn(),
    isCancellation: error => error instanceof Cancelled,
    patched: () => true,
    setHandler: () => {},
    log: { info: () => {}, warn: () => {} },
  };
  const result = await runDelegation(
    {
      owner: 'user:default/alice',
      workspaceKey: 'ws-no-sandbox',
      brief: { instructions: 'work' },
      quota: { exempt: true },
      steps: [{ id: 's1', title: 'Step 1', kind: 'agent', instructions: 'run' }],
    },
    deps,
    runtime,
    { workflowId: 'wf-no-sandbox', runId: 'run-no-sandbox', taskQueue: 'q' },
  );
  assert.equal(result.status, 'failed');
  assert.equal(result.steps.length, 1);
  assert.match(result.steps[0].error ?? '', /No live sandbox workers found/);
  assert.doesNotMatch(result.steps[0].error ?? '', /^Activity task failed$/);
});

test('formatStepError uses shared redactors without mangling normal text and keeps trailing verify errors', () => {
  for (const normal of [
    'Property token: string is missing',
    "Unknown compiler option 'skipLibChek'",
    "Property 'skipValidation' does not exist",
    'src/skills/index.ts(12,3)',
  ]) {
    assert.equal(formatStepError(new Error(normal)), normal);
  }

  const withSecrets = Object.assign(new Error('Activity task failed'), {
    cause: new Error(
      'clone https://alice:topsecretpass@git.example.com/repo.git failed with Bearer supersecrettoken12345 sk-1234567890abcdef sk_live_1234567890ab rk-1234567890abcdef ghp_1234567890abcdef github_pat_1234567890ab xoxb-1234567890abcdef',
    ),
  });
  const sanitized = formatStepError(withSecrets);
  assert.doesNotMatch(
    sanitized,
    /topsecretpass|supersecrettoken12345|sk-1234567890abcdef|sk_live_1234567890ab|rk-1234567890abcdef|ghp_1234567890abcdef|github_pat_1234567890ab|xoxb-1234567890abcdef/,
  );
  assert.match(sanitized, /https:\/\/alice:\[REDACTED\]@git\.example\.com\/repo\.git/);
  assert.match(sanitized, /Bearer \[redacted\]/);

  const stackLine = '  at someHelper (/workspace/tests/sample.test.ts:10:5)\n';
  const verifyOutput = `verify failed: ${stackLine.repeat(50)}AssertionError: expected 1 to equal 2`;
  assert.ok(verifyOutput.length > 2_800 && verifyOutput.length < 3_500);
  const kept = formatStepError(new Error(verifyOutput));
  assert.equal(kept, verifyOutput);
  assert.match(kept, /AssertionError: expected 1 to equal 2$/);

  const hugeVerifyOutput = `verify failed: ${stackLine.repeat(120)}AssertionError: expected 1 to equal 2`;
  assert.ok(hugeVerifyOutput.length > 5_000);
  const truncated = formatStepError(new Error(hugeVerifyOutput));
  assert.ok(truncated.length <= 4_000);
  assert.match(truncated, /^verify failed: /);
  assert.match(truncated, /AssertionError: expected 1 to equal 2$/);
});
