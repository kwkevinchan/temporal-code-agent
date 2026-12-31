import {
  PLAN_TOO_LONG,
  applyCeilings,
  baseBranchConflictOf,
  readDelegationPlan,
  repoConflictOf,
} from '../../domain/delegation/plan';
import {
  DEFAULT_PLAN_TTL_MS,
  type DelegationFinalResult,
  type DelegationStep,
  type DelegationWorkflowInput,
} from '../../domain/delegation/types';
import { redactSecrets, redactText } from '../../domain/security/redact';
import { causeMessageOf } from '../../domain/shared/errorMessage';
import { isRecord } from '../../domain/shared/record';
import { truncateHeadTail } from '../../domain/shared/truncate';
import { WorkflowFailure } from '../../domain/shared/workflowFailure';
import { isWorkspaceLostError } from '../../domain/workspace/types';
import type { DelegationRuntime } from '../ports/workflowRuntime';
import { registerDelegationHandlers } from './delegationMessages';
import { DelegationRun, RUN_KEY_TTL_SECONDS, stepOutcome, type DelegationDeps, type Ending } from './delegationRun';
import { finalizeDelegationChain } from './finalizeChain';
import { waitForStepApproval } from './stepApprovalWait';
import { runStep } from './stepRunner';

/** Replay marker, read only when a completed step went over a limit. Without it, the chain fails there. */
export const FINISHED_CHAIN_COMPLETES_PATCH = 'delegation-finished-chain-completes';

/** Replay marker, read only for a plan whose agent steps conflict. A history without it ran the plan. */
export const SANDBOX_CONFLICT_PATCH = 'delegation-sandbox-conflict';

/** Replay marker, read only for a plan whose base branches conflict. A history without it ran the plan. */
export const SANDBOX_BASE_BRANCH_PATCH = 'delegation-sandbox-base-branch';

const DEFAULT_MAX_ERROR_CHARS = 4_000;

/** Unwraps Temporal failure causes, redacts secrets with shared redactors, and truncates head+tail. */
export function formatStepError(error: unknown, maxLength = DEFAULT_MAX_ERROR_CHARS): string {
  const unwrapped = causeMessageOf(error);
  const sanitized = redactText(redactSecrets(unwrapped), []);
  return truncateHeadTail(sanitized, maxLength);
}

const EXECUTION_TIMEOUT: Ending = { status: 'timed_out', reason: 'execution_timeout' };
const PLAN_EXPIRED: Ending = { status: 'expired', reason: 'plan_expired' };

/**
 * The delegation workflow: waits for a quota slot, then runs the confirmed
 * steps one after the other in one shared workspace.
 *
 * The order of activity calls, timers and waits is part of the replay
 * contract: a change breaks delegations that are already in flight.
 */
export async function runDelegation(
  input: DelegationWorkflowInput,
  deps: DelegationDeps,
  runtime: DelegationRuntime,
  info: { workflowId: string; runId: string; taskQueue: string },
): Promise<DelegationFinalResult> {
  const plan = readDelegationPlan(input, runtime.now());
  const conflict = repoConflictOf(plan.steps);
  if (conflict && runtime.patched(SANDBOX_CONFLICT_PATCH)) {
    throw new WorkflowFailure(conflict, 'InvalidDelegationPlan');
  }
  const branchConflict = baseBranchConflictOf(plan.steps);
  if (branchConflict && runtime.patched(SANDBOX_BASE_BRANCH_PATCH)) {
    throw new WorkflowFailure(branchConflict, 'InvalidDelegationPlan');
  }
  const run = new DelegationRun(input, plan, deps, runtime, info);
  registerDelegationHandlers(run);
  try {
    await verifyOwner(run);
    run.ending = await waitForQuota(run);
    if (!run.ending) {
      const repoStep = plan.steps.filter(step => step.kind === 'agent').find(step => step.repo);
      await run.workspace.acquire(input.workspace?.workspaceId, repoStep);
      run.ending = await runSteps(run);
    }
  } catch (error) {
    if (runtime.isCancellation(error)) {
      run.ending = { status: 'cancelled', reason: 'workflow_cancelled' };
      await finalizeDelegationChain(run);
      throw error;
    }
    // An invalid plan fails the workflow, like every other error in the plan: nothing started yet.
    if (failureTypeOf(error) === PLAN_TOO_LONG) throw error;
    run.ending = { status: 'failed', reason: failureTypeOf(error) ?? formatStepError(error) };
  }
  return finalizeDelegationChain(run);
}

/** Checks the grant and stores the encrypted offline token. The workflow only ever sees ciphertext. */
async function verifyOwner(run: DelegationRun): Promise<void> {
  const { deps, input, plan, runId, workflowId } = run;
  const { limits, owner } = plan;
  const { approvedBy, grant, requestedBy, ticket } = input.delegation ?? {};
  const verified = await deps.orchestrator.verifyGrant({
    grant,
    requestedBy: requestedBy ?? owner,
    approvedBy,
    workflowId,
    runId,
  });
  run.verified = verified.verified === true;
  applyCeilings(plan, input, verified.delegationCeilings);
  if (verified.verified && verified.requestedBy && verified.requestedBy !== owner) {
    throw new WorkflowFailure(
      `verified grant requestedBy "${verified.requestedBy}" does not match owner "${owner}"`,
      'DelegationOwnerMismatch',
    );
  }
  if (!ticket) return;
  const longestRunMs = DEFAULT_PLAN_TTL_MS + run.executionExpiryMs + limits.approvalTimeoutMs;
  const { accepted } = await deps.orchestrator.acceptDelegationAuth({
    runId,
    workflowId,
    verified: run.verified,
    owner,
    ticket,
    maxTokens: limits.maxTokens,
    ttlSeconds: Math.max(RUN_KEY_TTL_SECONDS, Math.ceil(longestRunMs / 1000)),
  });
  run.authAccepted = accepted;
}

/** Waits for a slot until the plan expires. A chain that is exempt starts at once. */
async function waitForQuota(run: DelegationRun): Promise<Ending | undefined> {
  const { plan, quota, runtime, taskQueue } = run;
  const { limits, owner } = plan;
  if (runtime.now() >= plan.expiresAt) return PLAN_EXPIRED;
  if (quota.exempt) return undefined;
  await run.deps.orchestrator.requestQuotaSlot({
    quotaWorkflowId: quota.workflowId,
    owner,
    ...(quota.maxConcurrent !== undefined ? { maxConcurrent: quota.maxConcurrent } : {}),
    delegationWorkflowId: run.workflowId,
    taskQueue,
  });
  run.quotaRequested = true;
  await runtime.condition(
    () => run.quotaGranted || run.stopRequested !== undefined,
    Math.max(0, plan.expiresAt - runtime.now()),
  );
  run.queuedForQuota = false;
  if (run.stopped) return run.stopped;
  if (!run.quotaGranted) return PLAN_EXPIRED;
  run.status = 'running';
  await run.extendRunExpiry(run.executionExpiryMs + limits.approvalTimeoutMs);
  return undefined;
}

/** Runs the steps in order, including steps added on the way. */
async function runSteps(run: DelegationRun): Promise<Ending | undefined> {
  const { outcomes, steps, usage } = run;
  for (let index = 0; index < steps.length; index++) {
    run.currentStepIndex = index;
    const step = steps[index];
    const blocked = run.stopped ?? usage.overBudget;
    if (blocked) return blocked;
    if (usage.remainingExecutionMs <= 0) return EXECUTION_TIMEOUT;
    if (step.requiresApproval) {
      const approval = await approveStep(run, step);
      if (approval === 'rejected') continue;
      if (approval !== 'approved') return approval;
    }
    const ending = await executeStep(run, step, index);
    if (ending) return ending;
  }
  return outcomes.at(-1)?.status === 'failed' ? { status: 'failed', reason: 'step_failed' } : undefined;
}

async function approveStep(run: DelegationRun, step: DelegationStep): Promise<'approved' | 'rejected' | Ending> {
  const decision = await waitForStepApproval(run, step);
  if (decision === 'stopped') return run.stopped!;
  if (decision === 'timeout') return { status: 'timed_out', reason: 'approval_timeout' };
  // Restore the normal short lease TTL now that active execution is resuming.
  await run.workspace.heartbeat();
  const reason = run.approvalDecision?.reason;
  run.approvalDecision = undefined;
  if (decision === 'approve') return 'approved';
  run.outcomes.push(stepOutcome(step, { status: 'rejected', summary: reason ?? 'rejected by approver' }));
  return 'rejected';
}

/** Runs one step and records its outcome. A failed step ends the chain only for the reasons below. */
async function executeStep(run: DelegationRun, step: DelegationStep, index: number): Promise<Ending | undefined> {
  const { outcomes, plan, runtime, usage } = run;
  // A longer execution time than the record covers: renew the record for each step.
  if (plan.limits.maxExecutionMs > run.executionExpiryMs) await run.extendRunExpiry(run.executionExpiryMs);
  const attempt = await runStep(run, step, index);
  if ('outcome' in attempt) {
    outcomes.push(attempt.outcome);
    run.consecutiveFailures = 0;
    const { overBudget } = usage;
    // Before the next step, `runSteps` checks the budget again. After the last step nothing is left to stop.
    return overBudget && !runtime.patched(FINISHED_CHAIN_COMPLETES_PATCH) ? overBudget : undefined;
  }

  const { durationMs, error, timedOut, ranAsChild } = attempt;
  const recordFailure = (message: string) =>
    outcomes.push(stepOutcome(step, { status: 'failed', error: message, durationMs }));
  if (timedOut) {
    recordFailure('execution timeout reached');
    return EXECUTION_TIMEOUT;
  }
  if (run.stopped) return run.stopped;
  if (runtime.isCancellation(error)) throw error;
  if (isWorkspaceLostError(error)) {
    run.lostWorktreeStepId = step.id;
    recordFailure(`workspace_lost at step "${step.id}": ${formatStepError(error)}`);
    return { status: 'failed', reason: 'workspace_lost' };
  }
  recordFailure(formatStepError(error));
  // The token limit of a child is its own, not the budget of the chain.
  if (step.kind === 'agent' && !ranAsChild) {
    if (usage.overBudget) return usage.overBudget;
    if (isTokenLimitError(error)) return { status: 'failed', reason: 'token_budget_exceeded' };
  }
  run.consecutiveFailures += 1;
  if (run.consecutiveFailures < plan.limits.circuitBreakerThreshold) return undefined;
  run.circuitBreakerTrippedAt = runtime.now();
  return { status: 'failed', reason: 'circuit_breaker' };
}

/** True when an error or its cause chain carries the `TokenLimitReached` Temporal failure type. */
function isTokenLimitError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth++) {
    if ((current as { type?: unknown }).type === 'TokenLimitReached') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** The Temporal failure type of an error or of its cause. */
function failureTypeOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const { cause, type } = error as { type?: unknown; cause?: unknown };
  const candidates = [type, isRecord(cause) ? cause.type : undefined];
  return candidates.find((item): item is string => typeof item === 'string' && item !== '');
}
