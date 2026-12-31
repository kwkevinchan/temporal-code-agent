import type { DelegationFinalResult } from '../../domain/delegation/types';
import { messageOf } from '../../domain/shared/errorMessage';
import type { DelegationRun } from './delegationRun';

/**
 * Ends a delegation in a fixed order: snapshot and release the workspace,
 * publish the result to queries, deliver it, revoke the offline token, and give
 * back the quota slot. It also runs after a cancellation.
 */
export function finalizeDelegationChain(run: DelegationRun): Promise<DelegationFinalResult> {
  return run.runtime.nonCancellable(async () => {
    await run.workspace.close(run.lostWorktreeStepId !== undefined);
    // The receiver of the result can query this workflow, so the result must be visible first.
    const result = finalResult(run);
    run.status = result.status;
    run.finalResult = result;
    await deliver(run, result);
    // The delivery needs the offline token.
    await revokeAuth(run);
    await leaveQuota(run);
    return result;
  });
}

function finalResult(run: DelegationRun): DelegationFinalResult {
  const { circuitBreakerTrippedAt, ending, lostWorktreeStepId, usage } = run;
  const { id: workspaceId, sessionId } = run.workspace;
  return {
    delegationId: run.delegationId,
    owner: run.plan.owner,
    status: ending?.status ?? 'completed',
    ...(ending?.reason ? { reason: ending.reason } : {}),
    summary: summaryOf(run),
    ...(workspaceId ? { workspaceId } : {}),
    ...(sessionId ? { sessionId } : {}),
    steps: [...run.outcomes],
    usedTokens: usage.total.tokens,
    ...usage.tokenDetail,
    toolCalls: usage.total.toolCalls,
    executionMs: usage.total.executionMs,
    circuitBreakerTripped: circuitBreakerTrippedAt !== undefined,
    ...(circuitBreakerTrippedAt !== undefined ? { circuitBreakerTrippedAt } : {}),
    ...(lostWorktreeStepId ? { lostWorktreeStepId } : {}),
  };
}

function summaryOf(run: DelegationRun): string {
  const { ending, lostWorktreeStepId } = run;
  if (lostWorktreeStepId) {
    return `Delegation failed: worktree lost at step "${lostWorktreeStepId}". Workspace reverted to previous snapshot.`;
  }
  const progress = `${run.countOutcomes('completed')}/${run.steps.length} step(s).`;
  if (!ending?.reason) return `Delegation completed ${progress}`;
  return `Delegation ${ending.status} (${ending.reason}) after ${progress}`;
}

async function deliver(run: DelegationRun, result: DelegationFinalResult): Promise<void> {
  const { delegationId, plan, runId, runtime } = run;
  const delivery = run.input.resultDelivery;
  if (!delivery) return;
  try {
    const { owner } = plan;
    const { delivered, error } = await run.deps.orchestrator.deliverDelegationResult({ runId, owner, delivery, result });
    result.resultDelivered = delivered;
    if (error) result.deliveryError = error;
  } catch (error) {
    result.resultDelivered = false;
    result.deliveryError = messageOf(error);
    runtime.log.warn('delegation result delivery failed; owner can recover via fallback query', {
      delegationId,
      error: result.deliveryError,
    });
  }
}

async function revokeAuth({ authAccepted, delegationId, deps, runId, runtime }: DelegationRun): Promise<void> {
  if (!authAccepted) return;
  await deps.orchestrator.revokeDelegationAuth({ runId }).catch(error =>
    runtime.log.warn('delegation offline token revocation failed', { delegationId, error: messageOf(error) }),
  );
}

async function leaveQuota({ deps, quota, quotaGranted, quotaRequested, workflowId }: DelegationRun): Promise<void> {
  if (!quotaRequested) return;
  const { cancelQuotaRequest, releaseQuotaSlot } = deps.orchestrator;
  const leave = quotaGranted ? releaseQuotaSlot : cancelQuotaRequest;
  await leave({ quotaWorkflowId: quota.workflowId, delegationWorkflowId: workflowId }).catch(() => {});
}
