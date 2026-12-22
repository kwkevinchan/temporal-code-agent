import type { DelegationPlan } from '../../domain/delegation/plan';
import {
  quotaWorkflowIdFor,
  type AppendedUserMessage,
  type ApproveStepInput,
  type DelegationFinalResult,
  type DelegationRunStatus,
  type DelegationStatusSnapshot,
  type DelegationStep,
  type DelegationStepOutcome,
  type DelegationTarget,
  type DelegationWorkflowInput,
  type PendingApprovalState,
  type StopDelegationInput,
} from '../../domain/delegation/types';
import type { OrchestratorActivities } from '../ports/orchestratorActivities';
import type { SandboxProvider } from '../ports/sandboxProvider';
import type { CancelScope, DelegationRuntime } from '../ports/workflowRuntime';
import { ChainWorkspace } from './chainWorkspace';

/** Shortest lifetime of a run key, and the margin added when the run row is extended. */
export const RUN_KEY_TTL_SECONDS = 3600;

/**
 * Abstraction for invoking a target workflow entity from a delegation step.
 * v1 executes a Temporal child workflow in the same namespace; switching to
 * Temporal Nexus later only requires replacing this implementation.
 */
export type InvokeTargetFn = (
  target: DelegationTarget,
  input: Record<string, unknown>,
  options: { workflowId: string },
) => Promise<unknown>;

export type DelegationOrchestratorDeps = Pick<
  OrchestratorActivities,
  | 'verifyGrant'
  | 'acceptDelegationAuth'
  | 'revokeDelegationAuth'
  | 'issueRunKey'
  | 'revokeRunKey'
  | 'runToolCallCount'
  | 'sourceFor'
  | 'deliverDelegationResult'
  | 'requestQuotaSlot'
  | 'releaseQuotaSlot'
  | 'cancelQuotaRequest'
  | 'createWorkspace'
  | 'claimWorkspaceLease'
  | 'heartbeatWorkspaceLease'
  | 'commitWorkspaceSnapshot'
  | 'releaseWorkspaceLease'
> &
  Partial<Pick<OrchestratorActivities, 'extendDelegationRunExpiry' | 'prepareChildDelegation'>>;

export type DelegationDeps = {
  orchestrator: DelegationOrchestratorDeps;
  sandboxProvider: SandboxProvider;
  invokeTarget: InvokeTargetFn;
};

/** How a delegation ends when it does not complete all steps. */
export type Ending = { status: Exclude<DelegationFinalResult['status'], 'completed'>; reason: string };

/** What the chain has used, compared with its limits. */
class ChainUsage {
  tokens = 0;
  toolCalls = 0;
  executionMs = 0;
  /** Agent steps share one run, so its counters keep growing from step to step. */
  private agentRunTokens = 0;
  private agentRunToolCalls = 0;

  constructor(private readonly limits: DelegationPlan['limits']) {}

  /** Adds what the agent run used since the last step, and returns it. */
  addAgentRunTokens(total: number): number {
    const used = Math.max(0, total - this.agentRunTokens);
    this.agentRunTokens = Math.max(this.agentRunTokens, total);
    this.tokens += used;
    return used;
  }

  addAgentRunToolCalls(total: number): number {
    const used = Math.max(0, total - this.agentRunToolCalls);
    this.agentRunToolCalls = total;
    this.toolCalls += used;
    return used;
  }

  /** Counters to assume when the real ones cannot be read: nothing was used. */
  get lastAgentRun(): { usedTokens: number; calls: number } {
    return { usedTokens: this.agentRunTokens, calls: this.agentRunToolCalls };
  }

  /** The gateway compares this with the calls of the agent run, which leave out child workflows. */
  get agentRunToolCallLimit(): number {
    return Math.max(1, this.limits.maxToolCalls - (this.toolCalls - this.agentRunToolCalls));
  }

  get remainingTokens(): number {
    return Math.max(1, this.limits.maxTokens - this.tokens);
  }

  get remainingExecutionMs(): number {
    return this.limits.maxExecutionMs - this.executionMs;
  }

  get overBudget(): Ending | undefined {
    if (this.tokens >= this.limits.maxTokens) return { status: 'failed', reason: 'token_budget_exceeded' };
    if (this.toolCalls >= this.limits.maxToolCalls) return { status: 'failed', reason: 'tool_call_budget_exceeded' };
    return undefined;
  }
}

/** Settings and progress of one delegation. */
export class DelegationRun {
  readonly runId: string;
  readonly workflowId: string;
  readonly taskQueue: string;
  readonly delegationId: string;
  readonly quota: { exempt: boolean; workflowId: string; maxConcurrent?: number };
  readonly workspace: ChainWorkspace;
  readonly usage: ChainUsage;
  /** Grows when a running agent adds steps. */
  readonly steps: DelegationStep[];
  readonly outcomes: DelegationStepOutcome[] = [];

  status: DelegationRunStatus;
  verified = false;
  /** True when the run row stores an offline token that must be revoked at the end. */
  authAccepted = false;
  queuedForQuota: boolean;
  quotaRequested = false;
  quotaGranted: boolean;

  waitingForApproval?: PendingApprovalState;
  approvalDecision?: ApproveStepInput;
  stopRequested?: StopDelegationInput;
  /** The step that a stop request cancels. */
  activeStep?: CancelScope;

  currentStepIndex = 0;
  consecutiveFailures = 0;
  circuitBreakerTrippedAt?: number;
  lostWorktreeStepId?: string;
  private readonly messages: AppendedUserMessage[] = [];
  private deliveredMessages = 0;
  ending?: Ending;
  finalResult?: DelegationFinalResult;

  constructor(
    readonly input: DelegationWorkflowInput,
    readonly plan: DelegationPlan,
    readonly deps: DelegationDeps,
    readonly runtime: DelegationRuntime,
    info: { workflowId: string; runId: string; taskQueue: string },
  ) {
    const { quota } = input;
    const { limits, owner, workspaceKey } = plan;
    this.workflowId = info.workflowId;
    this.runId = `${info.workflowId}/${info.runId}`;
    this.taskQueue = info.taskQueue;
    this.delegationId = input.delegationId?.trim() || info.workflowId;
    this.quota = {
      exempt: quota?.exempt === true,
      workflowId: quota?.workflowId?.trim() || quotaWorkflowIdFor(owner),
      maxConcurrent: quota?.maxConcurrent,
    };
    this.status = this.quota.exempt ? 'running' : 'queued';
    this.queuedForQuota = !this.quota.exempt;
    this.quotaGranted = this.quota.exempt;
    this.steps = [...plan.steps];
    this.usage = new ChainUsage(limits);
    const { runId, delegationId } = this;
    this.workspace = new ChainWorkspace(deps, runtime, { runId, delegationId, owner, workspaceKey });
  }

  get stopped(): Ending | undefined {
    const { stopRequested } = this;
    return stopRequested && { status: 'stopped', reason: stopRequested.reason ?? 'stopped_by_user' };
  }

  /** Counts messages, and returns how many there are. */
  appendMessage(message: AppendedUserMessage): number {
    return this.messages.push(message);
  }

  /** Messages that no agent step has seen yet. */
  takeNewMessages(): AppendedUserMessage[] {
    const messages = this.messages.slice(this.deliveredMessages);
    this.deliveredMessages = this.messages.length;
    return messages;
  }

  countOutcomes(status: DelegationStepOutcome['status']): number {
    return this.outcomes.filter(outcome => outcome.status === status).length;
  }

  /** Keeps the run row, which stores the encrypted ticket, for `extraMs` plus a margin. */
  async extendRunExpiry(extraMs: number): Promise<void> {
    await this.deps.orchestrator.extendDelegationRunExpiry?.({
      runId: this.runId,
      ttlSeconds: Math.ceil(extraMs / 1000) + RUN_KEY_TTL_SECONDS,
    });
  }

  snapshot(): DelegationStatusSnapshot {
    const { circuitBreakerTrippedAt, finalResult, usage, waitingForApproval, workspace } = this;
    return {
      delegationId: this.delegationId,
      owner: this.plan.owner,
      status: this.status,
      ...(workspace.id ? { workspaceId: workspace.id } : {}),
      ...(workspace.sessionId ? { sessionId: workspace.sessionId } : {}),
      queuedForQuota: this.queuedForQuota,
      ...(waitingForApproval ? { waitingForApproval: { ...waitingForApproval } } : {}),
      currentStepIndex: this.currentStepIndex,
      totalSteps: this.steps.length,
      completedSteps: this.countOutcomes('completed'),
      failedSteps: this.countOutcomes('failed'),
      consecutiveFailures: this.consecutiveFailures,
      circuitBreakerTripped: circuitBreakerTrippedAt !== undefined,
      ...(circuitBreakerTrippedAt !== undefined ? { circuitBreakerTrippedAt } : {}),
      usedTokens: usage.tokens,
      toolCalls: usage.toolCalls,
      executionMs: usage.executionMs,
      planExpiresAt: this.plan.expiresAt,
      appendedMessages: [...this.messages],
      resultFinalized: finalResult !== undefined,
      ...(finalResult ? { finalResult } : {}),
    };
  }
}

/** Outcome fields that are the same for every step. */
export function stepOutcome(
  step: DelegationStep,
  fields: Pick<DelegationStepOutcome, 'status'> & Partial<DelegationStepOutcome>,
): DelegationStepOutcome {
  const { id, title, kind, entityRef } = step;
  return {
    stepId: id,
    title,
    kind,
    ...(entityRef ? { entityRef } : {}),
    usedTokens: 0,
    toolCalls: 0,
    durationMs: 0,
    ...fields,
  };
}
