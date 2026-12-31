import type { DelegationStep, PendingApprovalState } from '../../domain/delegation/types';
import { redactForLog } from '../../domain/security/redact';
import { sha256Hex } from '../../domain/shared/repoPath';
import { renewDuringWait, type DelegationRun } from './delegationRun';

/** What the approver sees of the input of a `workflow` step. Not truncated, so nothing is out of sight. */
function inputForApproval(step: DelegationStep): Pick<PendingApprovalState, 'input' | 'inputHash'> {
  if (step.kind !== 'workflow') return {};
  return {
    input: redactForLog(step.input, [], Number.POSITIVE_INFINITY),
    inputHash: sha256Hex(JSON.stringify(step.input)),
  };
}

/** Where an `agent` step works and whether it publishes, for the approver. */
function targetForApproval(
  step: DelegationStep,
): Pick<PendingApprovalState, 'repo' | 'baseBranch' | 'publishPr' | 'prTitle'> {
  if (step.kind !== 'agent') return {};
  const { repo, baseBranch, publishPr, prTitle } = step;
  return {
    ...(repo ? { repo } : {}),
    ...(baseBranch ? { baseBranch } : {}),
    ...(publishPr ? { publishPr } : {}),
    ...(prTitle ? { prTitle } : {}),
  };
}

/**
 * Waits until a person decides on a step. The wait does not use up execution
 * time. It keeps the workspace lease and the run row alive.
 */
export async function waitForStepApproval(
  run: DelegationRun,
  step: DelegationStep,
): Promise<'approve' | 'reject' | 'stopped' | 'timeout'> {
  const { id: stepId, title, entityRef, dod, selfAdded } = step;
  const { runtime, workspace } = run;
  const { approvalTimeoutMs } = run.plan.limits;
  const { leaseTtlMs, renewMs } = workspace.waitLease(approvalTimeoutMs);
  const requestedAt = runtime.now();
  const expiresAt = requestedAt + approvalTimeoutMs;
  run.waitingForApproval = {
    stepId,
    title,
    ...(entityRef ? { entityRef } : {}),
    ...(dod ? { dod } : {}),
    ...inputForApproval(step),
    ...targetForApproval(step),
    ...(selfAdded ? { selfAdded } : {}),
    requestedAt,
    expiresAt,
  };
  run.approvalDecision = undefined;
  run.status = 'waiting_approval';
  await workspace.heartbeat({ leaseTtlMs });
  await run.extendRunExpiry(approvalTimeoutMs + run.executionExpiryMs);

  const needsTick = Boolean(workspace.held || run.deps.orchestrator.extendDelegationRunExpiry);
  try {
    while (true) {
      if (run.stopRequested) return 'stopped';
      if (run.approvalDecision) return readDecision(run);
      const remaining = expiresAt - runtime.now();
      if (remaining <= 0) return 'timeout';
      const settled = await runtime.condition(
        () => run.approvalDecision !== undefined || run.stopRequested !== undefined,
        needsTick ? Math.min(remaining, renewMs) : remaining,
      );
      if (settled) continue;
      if (runtime.now() >= expiresAt) return 'timeout';
      await renewDuringWait(run, 'approval wait', { leaseTtlMs, remainingMs: Math.max(0, expiresAt - runtime.now()) });
    }
  } finally {
    run.waitingForApproval = undefined;
    run.status = 'running';
  }
}

/** Reads the field again, because an update can set it during an await. */
function readDecision({ approvalDecision }: DelegationRun): 'approve' | 'reject' {
  return approvalDecision?.decision === 'approve' ? 'approve' : 'reject';
}
