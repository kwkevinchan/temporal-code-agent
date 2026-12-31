import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { ApproveStepInput, DelegationStep, PendingApprovalState } from '../../domain/delegation/types';
import { registerDelegationHandlers } from './delegationMessages';
import type { DelegationRun } from './delegationRun';
import { waitForStepApproval } from './stepApprovalWait';

test('a workflow step that waits for approval shows its input, and a decision for other input is refused', async () => {
  let check: ((payload: ApproveStepInput) => void) | undefined;
  let shown: PendingApprovalState | undefined;
  const run = {
    plan: { limits: { approvalTimeoutMs: 60_000 } },
    workspace: {
      held: false,
      waitLease: () => ({ leaseTtlMs: 60_000, renewMs: 30_000 }),
      heartbeat: async () => {},
    },
    deps: { orchestrator: {} },
    executionExpiryMs: 0,
    extendRunExpiry: async () => {},
    runtime: {
      now: () => 0,
      setHandler: (definition: { name: string }, _handler: unknown, options?: { validator: typeof check }) => {
        if (definition.name === 'approveStep') check = options?.validator;
      },
      condition: async () => {
        shown = run.waitingForApproval;
        const decision = { stepId: 's1', decision: 'approve' as const };
        assert.throws(() => check!({ ...decision, inputHash: 'other' }), /inputHash does not match/);
        check!({ ...decision, inputHash: shown!.inputHash });
        run.approvalDecision = decision;
        return true;
      },
    },
  } as unknown as DelegationRun;
  registerDelegationHandlers(run);

  const step: DelegationStep = {
    id: 's1',
    title: 'Run tests',
    kind: 'workflow',
    entityRef: 'temporalworkflow:default/code-agent',
    target: { entityRef: 'temporalworkflow:default/code-agent', workflowType: 'w', taskQueue: 'q' },
    input: { repo: 'octo/demo', note: `ghp_${'x'.repeat(36)}` },
    selfAdded: true,
  };
  assert.equal(await waitForStepApproval(run, step), 'approve');
  assert.deepEqual(shown?.input, { repo: 'octo/demo', note: '[redacted]' });
  assert.equal(shown?.selfAdded, true);
  assert.match(shown!.inputHash!, /^[0-9a-f]{64}$/);
});

test('an added agent step with publishPr that waits for approval shows its target', async () => {
  let shown: PendingApprovalState | undefined;
  const run = {
    plan: { limits: { approvalTimeoutMs: 60_000 } },
    workspace: {
      held: false,
      waitLease: () => ({ leaseTtlMs: 60_000, renewMs: 30_000 }),
      heartbeat: async () => {},
    },
    deps: { orchestrator: {} },
    executionExpiryMs: 0,
    extendRunExpiry: async () => {},
    runtime: {
      now: () => 0,
      condition: async () => {
        shown = run.waitingForApproval;
        run.approvalDecision = { stepId: 's1', decision: 'reject' };
        return true;
      },
    },
  } as unknown as DelegationRun;
  const target = { repo: 'acme/app', baseBranch: 'main', publishPr: true, prTitle: 'fix: config' };

  await waitForStepApproval(run, {
    id: 's1',
    title: 'Fix',
    kind: 'agent',
    role: 'coder',
    instructions: 'work',
    ...target,
    selfAdded: true,
  } as DelegationStep);

  const { repo, baseBranch, publishPr, prTitle, selfAdded } = shown!;
  assert.deepEqual({ repo, baseBranch, publishPr, prTitle }, target);
  assert.equal(selfAdded, true);
});
