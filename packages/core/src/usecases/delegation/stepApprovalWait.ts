import type { DelegationStep } from '../../domain/delegation/types';
import { messageOf } from '../../domain/shared/errorMessage';
import type { DelegationRun } from './delegationRun';

/**
 * Waits until a person decides on a step. The wait does not use up execution
 * time. It keeps the workspace lease and the run row alive.
 */
export async function waitForStepApproval(
  run: DelegationRun,
  { id: stepId, title, entityRef, dod }: DelegationStep,
): Promise<'approve' | 'reject' | 'stopped' | 'timeout'> {
  const { delegationId, runtime, workspace } = run;
  const { approvalTimeoutMs, maxExecutionMs } = run.plan.limits;
  const { leaseTtlMs, renewMs } = workspace.waitLease(approvalTimeoutMs);
  const requestedAt = runtime.now();
  const expiresAt = requestedAt + approvalTimeoutMs;
  run.waitingForApproval = {
    stepId,
    title,
    ...(entityRef ? { entityRef } : {}),
    ...(dod ? { dod } : {}),
    requestedAt,
    expiresAt,
  };
  run.approvalDecision = undefined;
  run.status = 'waiting_approval';
  await workspace.heartbeat({ leaseTtlMs });
  await run.extendRunExpiry(approvalTimeoutMs + maxExecutionMs);

  const needsTick = Boolean(workspace.held || run.deps.orchestrator.extendDelegationRunExpiry);
  // A failed renewal must not end the wait: the next tick tries again.
  const renew = (renewal: Promise<void>, warning: string, attrs: Record<string, unknown> = {}) =>
    renewal.catch(error => runtime.log.warn(warning, { delegationId, ...attrs, error: messageOf(error) }));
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
      await renew(workspace.heartbeat({ leaseTtlMs }), 'workspace lease renewal during approval wait failed', {
        workspaceId: workspace.id,
      });
      await renew(
        run.extendRunExpiry(Math.max(0, expiresAt - runtime.now()) + maxExecutionMs),
        'delegation run expiry extension during approval wait failed',
      );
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
