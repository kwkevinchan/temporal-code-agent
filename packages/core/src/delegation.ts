import {
  ApplicationFailure,
  CancellationScope,
  CancelledFailure,
  ChildWorkflowCancellationType,
  condition,
  executeChild,
  isCancellation,
  log,
  setHandler,
  sleep,
  workflowInfo,
} from '@temporalio/workflow';
import {
  DEFAULT_WAIT_TICK_MS,
  MAX_SPEC_CHARS,
  ORCHESTRATOR_QUEUE,
  type RunKey,
  type WorkspaceActivityLease,
} from './domain/shared/constants';
import { resolveContractOperation, validateJsonSchema } from './domain/contracts/contractValidator';
import {
  addStep,
  appendMessage,
  approveStep,
  collectConfirmedWorkflowTargets,
  DEFAULT_PLAN_TTL_MS,
  delegationStatus,
  normalizeDelegationLimits,
  quotaSlotGranted,
  quotaWorkflowIdFor,
  resolvePlanExpiresAt,
  stopDelegation,
  validateStepDefinition,
  type AddStepInput,
  type AppendedUserMessage,
  type ApproveStepInput,
  type DelegationAgentStep,
  type DelegationBrief,
  type DelegationFinalResult,
  type DelegationLimits,
  type DelegationResultDeliveryConfig,
  type DelegationRunStatus,
  type DelegationStatusSnapshot,
  type DelegationStep,
  type DelegationStepOutcome,
  type DelegationTarget,
  type DelegationWorkflowInput,
  type DelegationWorkflowStep,
  type PendingApprovalState,
  type StopDelegationInput,
} from './delegationTypes';
import type { SandboxHandle, SandboxProvider } from './sandbox/provider';
import { truncateHeadTail } from './domain/shared/truncate';
import { isWorkspaceLostError } from './domain/workspace/types';

const WAIT_WORKSPACE_LEASE_TTL_MS = 25 * 60_000;
const RUN_KEY_TTL_SECONDS = 3600;
const SNAPSHOT_KEY_TTL_SECONDS = 300;
const DEFAULT_LEASE_TTL_MS = 120_000;
const DEFAULT_LEASE_HEARTBEAT_MS = 30_000;
const AGENT_STEP_MAX_SECONDS = 1800;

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

export function createChildWorkflowInvokeTarget(): InvokeTargetFn {
  return async (target, input, options) => {
    if (target.contract) {
      const op = resolveContractOperation(target.contract, target.operation);
      if (op.inputSchema) {
        const checked = validateJsonSchema(op.inputSchema, input);
        if (!checked.valid) {
          throw ApplicationFailure.nonRetryable(
            `contract input validation failed for ${target.entityRef} (${op.name}): ${checked.errors.join('; ')}`,
            'ContractValidationError',
          );
        }
      }
    }

    const result = await executeChild(target.workflowType, {
      taskQueue: target.taskQueue,
      workflowId: options.workflowId,
      args: [input],
      cancellationType: ChildWorkflowCancellationType.WAIT_CANCELLATION_COMPLETED,
    });

    if (target.contract) {
      const op = resolveContractOperation(target.contract, target.operation);
      if (op.outputSchema) {
        const checked = validateJsonSchema(op.outputSchema, result);
        if (!checked.valid) {
          throw ApplicationFailure.nonRetryable(
            `contract output validation failed for ${target.entityRef} (${op.name}): ${checked.errors.join('; ')}`,
            'ContractValidationError',
          );
        }
      }
    }

    return result;
  };
}

export type DelegationOrchestratorDeps = {
  verifyGrant: (args: {
    grant?: string;
    requestedBy?: string;
    approvedBy?: string;
    workflowId: string;
    runId: string;
  }) => Promise<{ verified: boolean; requestedBy?: string | null; approvedBy?: string | null }>;
  acceptDelegationAuth: (args: {
    runId: string;
    workflowId: string;
    verified: boolean;
    owner: string;
    ticket?: string;
    maxTokens: number;
    ttlSeconds: number;
  }) => Promise<{ accepted: boolean }>;
  extendDelegationRunExpiry?: (args: { runId: string; ttlSeconds: number }) => Promise<void>;
  prepareChildDelegation?: (args: {
    parentRunId: string;
    childWorkflowId: string;
    owner: string;
    approvedBy?: string;
    verified: boolean;
  }) => Promise<{ grant?: string; ticket?: string }>;
  revokeDelegationAuth: (args: { runId: string }) => Promise<{ revoked: boolean }>;
  issueRunKey: (args: {
    runId: string;
    ttlSeconds: number;
    maxTokens: number;
    maxToolCalls?: number;
    delegationWorkflowId?: string;
    delegationAllowedTargets?: Record<string, DelegationTarget>;
    mcp?: { verified: boolean; requestedBy?: string | null };
    repo?: string;
    branch?: string;
  }) => Promise<RunKey>;
  revokeRunKey: (args: {
    runId: string;
    extendTtlSeconds?: number;
    waiting?: { waiting: boolean; reason: string | null } | null;
  }) => Promise<{ usedTokens: number; toolCalls?: number }>;
  runToolCallCount: (args: { runId: string }) => Promise<{ calls: number; bytes: number }>;
  sourceFor: (args: {
    runId?: string;
    repo: string;
    branch: string;
    baseCommit?: string;
  }) => Promise<{ bundleUrl?: string }>;
  deliverDelegationResult: (args: {
    runId: string;
    owner: string;
    delivery: DelegationResultDeliveryConfig;
    result: DelegationFinalResult;
  }) => Promise<{ delivered: boolean; statusCode?: number; error?: string }>;
  requestQuotaSlot: (args: {
    quotaWorkflowId: string;
    owner: string;
    maxConcurrent?: number;
    delegationWorkflowId: string;
    taskQueue: string;
  }) => Promise<void>;
  releaseQuotaSlot: (args: { quotaWorkflowId: string; delegationWorkflowId: string }) => Promise<void>;
  cancelQuotaRequest: (args: { quotaWorkflowId: string; delegationWorkflowId: string }) => Promise<void>;
  createWorkspace: (args: { owner: string; holder?: string; repo?: string; baseBranch?: string }) => Promise<{
    workspace: { id: string; latestSnapshot?: { baseCommit?: string } | null };
    lease?: { leaseId: string };
    snapshotUploadUrl: string;
    heartbeatUrl: string;
    leaseHeartbeatMs: number;
    leaseTtlMs: number;
    maxSnapshotBytes: number;
    snapshotUrl?: string;
  }>;
  claimWorkspaceLease: (args: { workspaceId: string; owner: string; holder: string; repo?: string }) => Promise<{
    workspace: { id: string; latestSnapshot?: { baseCommit?: string } | null };
    lease: { leaseId: string };
    snapshotUploadUrl: string;
    heartbeatUrl: string;
    leaseHeartbeatMs: number;
    leaseTtlMs: number;
    maxSnapshotBytes: number;
    snapshotUrl?: string;
  }>;
  heartbeatWorkspaceLease: (args: {
    workspaceId: string;
    owner: string;
    leaseId: string;
    leaseTtlMs?: number;
    sandboxQueue?: string;
    worktreePath?: string;
  }) => Promise<{ leaseId: string; expiresAt: number }>;
  commitWorkspaceSnapshot: (args: {
    workspaceId: string;
    owner: string;
    leaseId: string;
    snapshot: {
      patchRef: { id: string; bytes: number; sha256: string };
      kind: 'git' | 'scratch';
      baseCommit?: string;
      opencodeSessionId?: string;
      compression: 'gzip';
      createdAt: number;
    };
    repo?: string;
    baseBranch?: string;
  }) => Promise<unknown>;
  releaseWorkspaceLease: (args: { workspaceId: string; owner: string; leaseId: string }) => Promise<unknown>;
};

export type DelegationWorkflowDeps = {
  orchestrator: DelegationOrchestratorDeps;
  sandboxProvider: SandboxProvider;
  invokeTarget?: InvokeTargetFn;
  workflowInfo?: () => { workflowId: string; runId: string; taskQueue?: string };
  nonCancellable?: <T>(fn: () => Promise<T>) => Promise<T>;
  setHandler?: typeof setHandler;
  condition?: (fn: () => boolean, timeoutMs?: number) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: { info: (msg: string, attrs?: Record<string, unknown>) => void; warn: (msg: string, attrs?: Record<string, unknown>) => void };
};

function formatBriefHeader(brief: DelegationBrief): string {
  const parts: string[] = ['## Delegation Brief', brief.instructions.trim()];
  if (brief.userMessage?.trim()) {
    parts.push('### Original User Request', brief.userMessage.trim());
  }
  if (brief.memorySnippets && brief.memorySnippets.length > 0) {
    parts.push('### Selected Memory', ...brief.memorySnippets.map(s => `- ${s}`));
  }
  if (brief.skills && brief.skills.length > 0) {
    parts.push('### Skills', ...brief.skills.map(s => `- ${s}`));
  }
  if (brief.attachments && brief.attachments.length > 0) {
    const lines = brief.attachments.map(a =>
      a.content ? `- ${a.name}:\n${a.content}` : a.url ? `- ${a.name}: ${a.url}` : `- ${a.name}`,
    );
    parts.push('### Attachments', ...lines);
  }
  return parts.join('\n\n');
}

function buildAgentStepSpec(
  brief: DelegationBrief,
  step: DelegationAgentStep,
  stepIndex: number,
  newMessages: readonly AppendedUserMessage[],
): string {
  const sections: string[] = [];
  if (stepIndex === 0) {
    sections.push(formatBriefHeader(brief));
  }
  sections.push(`## Step ${stepIndex + 1}: ${step.title}`, step.instructions);
  if (step.dod) {
    sections.push(`### Definition of Done\n${step.dod}`);
  }
  if (newMessages.length > 0) {
    sections.push(
      '### Additional Messages from User (verbatim)',
      ...newMessages.map(m => `[${m.sentAt}]${m.from ? ` (${m.from})` : ''}: ${m.message}`),
    );
  }
  return truncateHeadTail(sections.join('\n\n'), MAX_SPEC_CHARS);
}

function extractChildUsage(output: unknown): { usedTokens: number; toolCalls: number; summary?: string } {
  if (!output || typeof output !== 'object' || Array.isArray(output)) {
    return { usedTokens: 0, toolCalls: 0 };
  }
  const rec = output as Record<string, unknown>;
  const usedTokens =
    typeof rec.usedTokens === 'number' && Number.isFinite(rec.usedTokens) && rec.usedTokens > 0
      ? Math.floor(rec.usedTokens)
      : 0;
  const toolCalls =
    typeof rec.toolCalls === 'number' && Number.isFinite(rec.toolCalls) && rec.toolCalls > 0
      ? Math.floor(rec.toolCalls)
      : 0;
  const summary = typeof rec.summary === 'string' && rec.summary.trim() ? rec.summary.trim() : undefined;
  return { usedTokens, toolCalls, ...(summary ? { summary } : {}) };
}

function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const rec = error as { type?: unknown; cause?: unknown };
  if (typeof rec.type === 'string' && rec.type) return rec.type;
  if (rec.cause && typeof rec.cause === 'object') {
    const causeType = (rec.cause as { type?: unknown }).type;
    if (typeof causeType === 'string' && causeType) return causeType;
  }
  return undefined;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export async function runDelegationWorkflow(
  rawInput: DelegationWorkflowInput,
  deps: DelegationWorkflowDeps,
): Promise<DelegationFinalResult> {
  const wfInfo = (deps.workflowInfo ?? workflowInfo)();
  const workflowId = wfInfo.workflowId;
  const runId = `${workflowId}/${wfInfo.runId}`;
  const taskQueue = wfInfo.taskQueue ?? ORCHESTRATOR_QUEUE;
  const nonCancellable = deps.nonCancellable ?? (fn => CancellationScope.nonCancellable(fn));
  const registerHandler = deps.setHandler ?? setHandler;
  const waitCondition =
    deps.condition ?? ((fn, timeoutMs) => (timeoutMs === undefined ? condition(fn) : condition(fn, timeoutMs)));
  const wfSleep = deps.sleep ?? (ms => sleep(ms));
  const now = deps.now ?? (() => Date.now());
  const wfLog = deps.log ?? log;
  const invokeTarget = deps.invokeTarget ?? createChildWorkflowInvokeTarget();

  // --- 1. Validate plan & freeze limits ---
  if (!rawInput || typeof rawInput !== 'object') {
    throw ApplicationFailure.nonRetryable('delegation input must be an object', 'InvalidDelegationInput');
  }
  const owner = typeof rawInput.owner === 'string' ? rawInput.owner.trim() : '';
  const workspaceKey = typeof rawInput.workspaceKey === 'string' ? rawInput.workspaceKey.trim() : '';
  if (!owner) throw ApplicationFailure.nonRetryable('owner is required', 'InvalidDelegationInput');
  if (!workspaceKey) throw ApplicationFailure.nonRetryable('workspaceKey is required', 'InvalidDelegationInput');
  if (!rawInput.brief || typeof rawInput.brief.instructions !== 'string' || !rawInput.brief.instructions.trim()) {
    throw ApplicationFailure.nonRetryable('brief.instructions is required', 'InvalidDelegationInput');
  }
  let limits: DelegationLimits;
  let planExpiresAt: number;
  try {
    limits = normalizeDelegationLimits(rawInput.limits);
    planExpiresAt = resolvePlanExpiresAt(rawInput, now());
  } catch (error) {
    throw ApplicationFailure.nonRetryable(errorMessageOf(error), 'InvalidDelegationInput');
  }
  if (!Array.isArray(rawInput.steps) || rawInput.steps.length === 0) {
    throw ApplicationFailure.nonRetryable('steps must be a non-empty array', 'InvalidDelegationInput');
  }
  if (rawInput.steps.length > limits.maxSteps) {
    throw ApplicationFailure.nonRetryable(
      `plan has ${rawInput.steps.length} steps, exceeding maxSteps (${limits.maxSteps})`,
      'StepBudgetExceeded',
    );
  }
  const steps: DelegationStep[] = [];
  const seenStepIds = new Set<string>();
  for (const rawStep of rawInput.steps) {
    let parsed: DelegationStep;
    try {
      parsed = validateStepDefinition(rawStep, limits);
    } catch (error) {
      throw ApplicationFailure.nonRetryable(errorMessageOf(error), 'InvalidDelegationPlan');
    }
    if (seenStepIds.has(parsed.id)) {
      throw ApplicationFailure.nonRetryable(`duplicate step id "${parsed.id}"`, 'InvalidDelegationPlan');
    }
    seenStepIds.add(parsed.id);
    steps.push(parsed);
  }
  const confirmedWorkflowTargets = collectConfirmedWorkflowTargets(steps);

  if (rawInput.resultDelivery) {
    const rawDelivery = rawInput.resultDelivery as Record<string, unknown>;
    if (rawDelivery.backstageBaseUrl !== undefined || rawDelivery.backstageAuthUrl !== undefined) {
      throw ApplicationFailure.nonRetryable(
        'resultDelivery cannot override orchestrator backstageBaseUrl or backstageAuthUrl',
        'InvalidDelegationInput',
      );
    }
  }
  const delegationId = rawInput.delegationId?.trim() || workflowId;
  const quotaExempt = rawInput.quota?.exempt === true;
  const quotaWorkflowId = rawInput.quota?.workflowId?.trim() || quotaWorkflowIdFor(owner);
  const maxConcurrent = rawInput.quota?.maxConcurrent;

  // --- 2. Workflow mutable state ---
  let status: DelegationRunStatus = quotaExempt ? 'running' : 'queued';
  let queuedForQuota = !quotaExempt;
  let quotaRequested = false;
  let quotaGranted = quotaExempt;
  let waitingForApproval: PendingApprovalState | undefined;
  let approvalDecision: ApproveStepInput | undefined;
  let stopRequested: { reason?: string; stoppedBy?: string } | undefined;
  let activeStepScope: CancellationScope | undefined;

  let currentStepIndex = 0;
  let consecutiveFailures = 0;
  let circuitBreakerTripped = false;
  let circuitBreakerTrippedAt: number | undefined;
  let totalUsedTokens = 0;
  let previousAgentRunTokens = 0;
  let totalToolCalls = 0;
  let previousRunToolCalls = 0;
  let elapsedExecutionMs = 0;
  let lostWorktreeStepId: string | undefined;

  let workspaceId: string | undefined;
  let workspaceLeaseId: string | undefined;
  let workspaceSnapshotUrl: string | undefined;
  let workspaceSnapshotUploadUrl: string | undefined;
  let workspaceHeartbeatUrl: string | undefined;
  let workspaceLeaseHeartbeatMs = DEFAULT_LEASE_HEARTBEAT_MS;
  let workspaceLeaseTtlMs = DEFAULT_LEASE_TTL_MS;
  let workspaceMaxSnapshotBytes: number | undefined;
  let workspaceBaseCommit: string | undefined;
  let workspaceRepo: string | undefined;
  let workspaceBaseBranch: string | undefined;
  let sandboxHandle: SandboxHandle | undefined;
  let sessionId: string | undefined;
  let authAccepted = false;
  let effectiveVerified = false;

  const stepOutcomes: DelegationStepOutcome[] = [];
  const appendedMessages: AppendedUserMessage[] = [];
  let deliveredMessageCursor = 0;
  let resultFinalized = false;
  let finalResult: DelegationFinalResult | undefined;

  // --- 3. Register Queries, Signals, and Validated Updates ---
  registerHandler(delegationStatus, (): DelegationStatusSnapshot => ({
    delegationId,
    owner,
    status,
    ...(workspaceId ? { workspaceId } : {}),
    ...(sessionId ? { sessionId } : {}),
    queuedForQuota,
    ...(waitingForApproval ? { waitingForApproval: { ...waitingForApproval } } : {}),
    currentStepIndex,
    totalSteps: steps.length,
    completedSteps: stepOutcomes.filter(s => s.status === 'completed').length,
    failedSteps: stepOutcomes.filter(s => s.status === 'failed').length,
    consecutiveFailures,
    circuitBreakerTripped,
    ...(circuitBreakerTrippedAt !== undefined ? { circuitBreakerTrippedAt } : {}),
    usedTokens: totalUsedTokens,
    toolCalls: totalToolCalls,
    executionMs: elapsedExecutionMs,
    planExpiresAt,
    appendedMessages: [...appendedMessages],
    resultFinalized,
    ...(finalResult ? { finalResult } : {}),
  }));

  registerHandler(quotaSlotGranted, () => {
    quotaGranted = true;
  });

  registerHandler(
    approveStep,
    (payload: ApproveStepInput) => {
      approvalDecision = {
        stepId: payload.stepId.trim(),
        decision: payload.decision,
        ...(payload.reason?.trim() ? { reason: payload.reason.trim() } : {}),
        ...(payload.decidedBy?.trim() ? { decidedBy: payload.decidedBy.trim() } : {}),
      };
      return {
        accepted: true as const,
        stepId: approvalDecision.stepId,
        decision: approvalDecision.decision,
      };
    },
    {
      validator: (payload: ApproveStepInput) => {
        if (!waitingForApproval) {
          throw ApplicationFailure.nonRetryable('delegation is not currently waiting for step approval', 'NotWaitingForApproval');
        }
        if (approvalDecision !== undefined) {
          throw ApplicationFailure.nonRetryable('current pending approval has already been decided', 'ApprovalAlreadyDecided');
        }
        if (!payload || typeof payload !== 'object') {
          throw ApplicationFailure.nonRetryable('approval payload must be an object', 'InvalidApproval');
        }
        if (typeof payload.stepId !== 'string' || payload.stepId.trim() !== waitingForApproval.stepId) {
          throw ApplicationFailure.nonRetryable(
            `stepId does not match pending approval "${waitingForApproval.stepId}"`,
            'StepIdMismatch',
          );
        }
        if (payload.decision !== 'approve' && payload.decision !== 'reject') {
          throw ApplicationFailure.nonRetryable('decision must be "approve" or "reject"', 'InvalidApproval');
        }
      },
    },
  );

  registerHandler(
    addStep,
    (payload: AddStepInput) => {
      const validated = validateStepDefinition(
        { ...(payload.step as Record<string, unknown>), selfAdded: true },
        limits,
        { requireDodAndEntityRef: true },
      );
      seenStepIds.add(validated.id);
      steps.push(validated);
      return {
        accepted: true as const,
        stepId: validated.id,
        totalSteps: steps.length,
      };
    },
    {
      validator: (payload: AddStepInput) => {
        if (resultFinalized || stopRequested) {
          throw ApplicationFailure.nonRetryable('cannot add steps after delegation has ended', 'DelegationEnded');
        }
        if (!payload || typeof payload !== 'object' || !payload.step) {
          throw ApplicationFailure.nonRetryable('addStep requires a step payload', 'InvalidStep');
        }
        if (steps.length >= limits.maxSteps) {
          throw ApplicationFailure.nonRetryable(
            `step budget reached (${limits.maxSteps} max steps)`,
            'StepBudgetExceeded',
          );
        }
        let validated: DelegationStep;
        try {
          validated = validateStepDefinition(
            { ...(payload.step as Record<string, unknown>), selfAdded: true },
            limits,
            { requireDodAndEntityRef: true },
          );
        } catch (error) {
          throw ApplicationFailure.nonRetryable(errorMessageOf(error), 'InvalidStep');
        }
        if (seenStepIds.has(validated.id)) {
          throw ApplicationFailure.nonRetryable(`duplicate step id "${validated.id}"`, 'DuplicateStepId');
        }
      },
    },
  );

  registerHandler(
    appendMessage,
    (payload: { message: string; from?: string; sentAt?: string }) => {
      appendedMessages.push({
        message: payload.message,
        ...(payload.from?.trim() ? { from: payload.from.trim() } : {}),
        sentAt: payload.sentAt?.trim() || new Date(now()).toISOString(),
      });
      return {
        accepted: true as const,
        totalMessages: appendedMessages.length,
      };
    },
    {
      validator: (payload: { message: string }) => {
        if (resultFinalized || stopRequested) {
          throw ApplicationFailure.nonRetryable('cannot append message after delegation has ended', 'DelegationEnded');
        }
        if (!payload || typeof payload.message !== 'string' || !payload.message.trim()) {
          throw ApplicationFailure.nonRetryable('message must be a non-empty string', 'InvalidMessage');
        }
      },
    },
  );

  registerHandler(
    stopDelegation,
    (payload?: StopDelegationInput) => {
      stopRequested = {
        ...(payload?.reason?.trim() ? { reason: payload.reason.trim() } : {}),
        ...(payload?.stoppedBy?.trim() ? { stoppedBy: payload.stoppedBy.trim() } : {}),
      };
      activeStepScope?.cancel();
      return { accepted: true as const };
    },
    {
      validator: (payload?: StopDelegationInput) => {
        if (resultFinalized) {
          throw ApplicationFailure.nonRetryable('delegation has already ended', 'DelegationEnded');
        }
        if (payload?.reason !== undefined && (typeof payload.reason !== 'string' || !payload.reason.trim())) {
          throw ApplicationFailure.nonRetryable('stop reason must be non-empty when provided', 'InvalidStopReason');
        }
      },
    },
  );

  // --- Helpers ---
  const getApprovalDecision = (): ApproveStepInput | undefined => approvalDecision;
  const getStopRequested = (): { reason?: string; stoppedBy?: string } | undefined => stopRequested;

  const buildLeaseContext = (runKey: RunKey): WorkspaceActivityLease | undefined => {
    if (!workspaceId || !workspaceLeaseId || !workspaceHeartbeatUrl) return undefined;
    return {
      heartbeatUrl: workspaceHeartbeatUrl,
      leaseId: workspaceLeaseId,
      runKey: runKey.key,
      intervalMs: workspaceLeaseHeartbeatMs,
    };
  };

  const heartbeatLeaseNow = async (ttlOverrideMs?: number, handleOverride?: SandboxHandle): Promise<void> => {
    if (!workspaceId || !workspaceLeaseId) return;
    await deps.orchestrator.heartbeatWorkspaceLease({
      workspaceId,
      owner,
      leaseId: workspaceLeaseId,
      ...(ttlOverrideMs !== undefined ? { leaseTtlMs: ttlOverrideMs } : {}),
      ...(handleOverride ? { worktreePath: handleOverride.path, sandboxQueue: handleOverride.sandboxQueue } : {}),
    });
  };

  const waitLeaseTtlMs = (windowMs: number): number => {
    const bounded = Math.max(workspaceLeaseTtlMs, WAIT_WORKSPACE_LEASE_TTL_MS);
    return Math.min(bounded, windowMs + workspaceLeaseTtlMs);
  };

  const waitLeaseRenewMs = (ttl: number): number =>
    Math.max(workspaceLeaseHeartbeatMs, Math.min(DEFAULT_WAIT_TICK_MS, Math.floor((ttl * 2) / 5)));

  const extendRunExpiry = async (extraMs: number): Promise<void> => {
    if (!deps.orchestrator.extendDelegationRunExpiry) return;
    const ttlSeconds = Math.max(RUN_KEY_TTL_SECONDS, Math.ceil(extraMs / 1000));
    await deps.orchestrator.extendDelegationRunExpiry({ runId, ttlSeconds });
  };

  const waitForStepApproval = async (step: DelegationStep): Promise<'approved' | 'rejected' | 'stopped' | 'timeout'> => {
    const waitStarted = now();
    const timeoutMs = limits.approvalTimeoutMs;
    const ttl = waitLeaseTtlMs(timeoutMs);
    const tickInterval = waitLeaseRenewMs(ttl);

    waitingForApproval = {
      stepId: step.id,
      title: step.title,
      ...(step.entityRef ? { entityRef: step.entityRef } : {}),
      ...(step.dod ? { dod: step.dod } : {}),
      requestedAt: waitStarted,
      expiresAt: waitStarted + timeoutMs,
    };
    approvalDecision = undefined;
    status = 'waiting_approval';

    if (workspaceId && workspaceLeaseId) {
      await heartbeatLeaseNow(ttl);
    }
    await extendRunExpiry(timeoutMs + limits.maxExecutionMs + RUN_KEY_TTL_SECONDS * 1000);

    try {
      while (true) {
        if (getStopRequested() !== undefined) return 'stopped';
        const currentDecision = getApprovalDecision();
        if (currentDecision !== undefined) {
          return currentDecision.decision === 'approve' ? 'approved' : 'rejected';
        }
        const remaining = waitStarted + timeoutMs - now();
        if (remaining <= 0) return 'timeout';
        const needsTick = Boolean((workspaceId && workspaceLeaseId) || deps.orchestrator.extendDelegationRunExpiry);
        const slice = needsTick ? Math.min(remaining, tickInterval) : remaining;
        const settled = await waitCondition(
          () => getApprovalDecision() !== undefined || getStopRequested() !== undefined,
          slice,
        );
        if (settled) {
          if (getStopRequested() !== undefined) return 'stopped';
          const decided = getApprovalDecision();
          if (decided !== undefined) {
            return decided.decision === 'approve' ? 'approved' : 'rejected';
          }
        }
        if (now() >= waitStarted + timeoutMs) return 'timeout';
        if (workspaceId && workspaceLeaseId) {
          try {
            await heartbeatLeaseNow(ttl);
          } catch (error) {
            wfLog.warn('workspace lease renewal during approval wait failed', {
              delegationId,
              workspaceId,
              error: errorMessageOf(error),
            });
          }
        }
        if (deps.orchestrator.extendDelegationRunExpiry) {
          try {
            await extendRunExpiry(Math.max(0, waitStarted + timeoutMs - now()) + limits.maxExecutionMs + RUN_KEY_TTL_SECONDS * 1000);
          } catch (error) {
            wfLog.warn('delegation run expiry extension during approval wait failed', {
              delegationId,
              error: errorMessageOf(error),
            });
          }
        }
      }
    } finally {
      waitingForApproval = undefined;
      if (status === 'waiting_approval') status = 'running';
    }
  };

  let terminalStatus: DelegationFinalResult['status'] = 'completed';
  let terminalReason: string | undefined;

  try {
    // --- 4. Verify grant & accept encrypted offline token (ciphertext only!) ---
    const verifiedGrant = await deps.orchestrator.verifyGrant({
      grant: rawInput.delegation?.grant,
      requestedBy: rawInput.delegation?.requestedBy ?? owner,
      approvedBy: rawInput.delegation?.approvedBy,
      workflowId,
      runId,
    });
    effectiveVerified = verifiedGrant.verified === true;
    if (verifiedGrant.verified && verifiedGrant.requestedBy && verifiedGrant.requestedBy !== owner) {
      throw ApplicationFailure.nonRetryable(
        `verified grant requestedBy "${verifiedGrant.requestedBy}" does not match owner "${owner}"`,
        'DelegationOwnerMismatch',
      );
    }

    if (rawInput.delegation?.ticket) {
      const auth = await deps.orchestrator.acceptDelegationAuth({
        runId,
        workflowId,
        verified: effectiveVerified,
        owner,
        ticket: rawInput.delegation.ticket,
        maxTokens: limits.maxTokens,
        ttlSeconds: Math.max(
          RUN_KEY_TTL_SECONDS,
          Math.ceil((DEFAULT_PLAN_TTL_MS + limits.maxExecutionMs + limits.approvalTimeoutMs) / 1000),
        ),
      });
      authAccepted = auth.accepted;
    }

    // --- 5. Plan expiry check before starting / during quota queueing ---
    if (now() >= planExpiresAt) {
      terminalStatus = 'expired';
      terminalReason = 'plan_expired';
    } else if (!quotaExempt) {
      status = 'queued';
      queuedForQuota = true;
      await deps.orchestrator.requestQuotaSlot({
        quotaWorkflowId,
        owner,
        ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
        delegationWorkflowId: workflowId,
        taskQueue,
      });
      quotaRequested = true;

      const remainingPlanMs = Math.max(0, planExpiresAt - now());
      await waitCondition(() => quotaGranted || stopRequested !== undefined, remainingPlanMs);
      queuedForQuota = false;

      if (stopRequested) {
        terminalStatus = 'stopped';
        terminalReason = stopRequested.reason ?? 'stopped_by_user';
      } else if (!quotaGranted) {
        terminalStatus = 'expired';
        terminalReason = 'plan_expired';
      } else {
        status = 'running';
        await extendRunExpiry(limits.maxExecutionMs + limits.approvalTimeoutMs + RUN_KEY_TTL_SECONDS * 1000);
      }
    }

    // --- 6. Acquire shared workspace (1 workspace & lease per chain) ---
    if (terminalStatus === 'completed') {
      if (rawInput.workspace?.workspaceId) {
        const claimed = await deps.orchestrator.claimWorkspaceLease({
          workspaceId: rawInput.workspace.workspaceId,
          owner,
          holder: runId,
        });
        workspaceId = claimed.workspace.id;
        workspaceLeaseId = claimed.lease.leaseId;
        workspaceSnapshotUploadUrl = claimed.snapshotUploadUrl;
        workspaceHeartbeatUrl = claimed.heartbeatUrl;
        workspaceLeaseHeartbeatMs = claimed.leaseHeartbeatMs;
        workspaceLeaseTtlMs = claimed.leaseTtlMs;
        workspaceMaxSnapshotBytes = claimed.maxSnapshotBytes;
        workspaceSnapshotUrl = claimed.snapshotUrl;
        workspaceBaseCommit = claimed.workspace.latestSnapshot?.baseCommit;
      } else {
        const created = await deps.orchestrator.createWorkspace({
          owner,
          holder: runId,
        });
        workspaceId = created.workspace.id;
        workspaceLeaseId = created.lease?.leaseId;
        workspaceSnapshotUploadUrl = created.snapshotUploadUrl;
        workspaceHeartbeatUrl = created.heartbeatUrl;
        workspaceLeaseHeartbeatMs = created.leaseHeartbeatMs;
        workspaceLeaseTtlMs = created.leaseTtlMs;
        workspaceMaxSnapshotBytes = created.maxSnapshotBytes;
        workspaceSnapshotUrl = created.snapshotUrl;
      }
    }

    // --- 7. Sequential step execution loop ---
    if (terminalStatus === 'completed') {
      for (let idx = 0; idx < steps.length; idx++) {
        currentStepIndex = idx;
        const step = steps[idx];

        if (stopRequested) {
          terminalStatus = 'stopped';
          terminalReason = stopRequested.reason ?? 'stopped_by_user';
          break;
        }
        if (totalUsedTokens >= limits.maxTokens) {
          terminalStatus = 'failed';
          terminalReason = 'token_budget_exceeded';
          break;
        }
        if (totalToolCalls >= limits.maxToolCalls) {
          terminalStatus = 'failed';
          terminalReason = 'tool_call_budget_exceeded';
          break;
        }
        if (elapsedExecutionMs >= limits.maxExecutionMs) {
          terminalStatus = 'timed_out';
          terminalReason = 'execution_timeout';
          break;
        }

        // Step-level approval wait (24h independent timer; pauses 2h execution timer!)
        if (step.requiresApproval) {
          const decision = await waitForStepApproval(step);
          if (decision === 'stopped') {
            terminalStatus = 'stopped';
            terminalReason = getStopRequested()?.reason ?? 'stopped_by_user';
            break;
          }
          if (decision === 'timeout') {
            terminalStatus = 'timed_out';
            terminalReason = 'approval_timeout';
            break;
          }
          // Restore short lease TTL when active execution resumes.
          if (workspaceId && workspaceLeaseId) {
            await heartbeatLeaseNow();
          }
          if (decision === 'rejected') {
            stepOutcomes.push({
              stepId: step.id,
              title: step.title,
              kind: step.kind,
              ...(step.entityRef ? { entityRef: step.entityRef } : {}),
              status: 'rejected',
              summary: getApprovalDecision()?.reason ?? 'rejected by approver',
              usedTokens: 0,
              toolCalls: 0,
              durationMs: 0,
            });
            approvalDecision = undefined;
            continue;
          }
          approvalDecision = undefined;
        }

        const remainingExecMs = limits.maxExecutionMs - elapsedExecutionMs;
        if (remainingExecMs <= 0) {
          terminalStatus = 'timed_out';
          terminalReason = 'execution_timeout';
          break;
        }

        const stepStart = now();
        let timedOutExecution = false;
        const stepScope = new CancellationScope();
        activeStepScope = stepScope;

        const timerScope = new CancellationScope();
        const timerPromise = timerScope.run(async () => {
          await wfSleep(remainingExecMs);
          timedOutExecution = true;
          stepScope.cancel();
        });

        try {
          const outcome = await stepScope.run(async (): Promise<DelegationStepOutcome> => {
            if (step.kind === 'agent') {
              const remainingTokens = Math.max(1, limits.maxTokens - totalUsedTokens);
              const remainingParentCallsCap = Math.max(
                1,
                limits.maxToolCalls - (totalToolCalls - previousRunToolCalls),
              );
              const runKey = await deps.orchestrator.issueRunKey({
                runId,
                ttlSeconds: RUN_KEY_TTL_SECONDS,
                maxTokens: remainingTokens,
                maxToolCalls: remainingParentCallsCap,
                delegationWorkflowId: workflowId,
                delegationAllowedTargets: confirmedWorkflowTargets,
                mcp: { verified: effectiveVerified, requestedBy: owner },
                ...(step.repo ? { repo: step.repo } : {}),
                ...(step.baseBranch ? { branch: step.baseBranch } : {}),
              });
              const leaseCtx = buildLeaseContext(runKey);
              try {
                if (!sandboxHandle) {
                  const bundleUrl =
                    step.repo && step.baseBranch
                      ? (
                          await deps.orchestrator.sourceFor({
                            runId,
                            repo: step.repo,
                            branch: step.baseBranch,
                            ...(workspaceBaseCommit ? { baseCommit: workspaceBaseCommit } : {}),
                          })
                        ).bundleUrl
                      : undefined;
                  const createdHandle = await deps.sandboxProvider.create({
                    workspaceKey,
                    taskId: `${delegationId}-chain`,
                    ...(step.repo ? { repo: step.repo } : {}),
                    ...(step.baseBranch ? { baseBranch: step.baseBranch } : {}),
                    ...(bundleUrl ? { bundleUrl } : {}),
                    runKey: runKey.key,
                    scratch: !step.repo,
                    ...(workspaceId ? { workspaceId } : {}),
                    ...(workspaceSnapshotUrl ? { snapshotUrl: workspaceSnapshotUrl } : {}),
                    ...(leaseCtx ? { workspaceLease: leaseCtx } : {}),
                  });
                  sandboxHandle = createdHandle;
                  if (step.repo) {
                    workspaceRepo = step.repo;
                    workspaceBaseBranch = step.baseBranch;
                  }
                  if (createdHandle.opencodeSessionId && !sessionId) {
                    sessionId = createdHandle.opencodeSessionId;
                  }
                  if (workspaceId && workspaceLeaseId) {
                    await heartbeatLeaseNow(undefined, createdHandle);
                  }
                }
                const activeHandle = sandboxHandle;

                const newMessages = appendedMessages.slice(deliveredMessageCursor);
                deliveredMessageCursor = appendedMessages.length;
                const prompt = buildAgentStepSpec(rawInput.brief, step, idx, newMessages);

                const execRes = await deps.sandboxProvider.exec(activeHandle, {
                  workspaceKey,
                  role: step.role ?? 'coder',
                  spec: prompt,
                  llmBaseUrl: runKey.baseUrl,
                  runKey: runKey.key,
                  ...(runKey.mcpUrl ? { mcpUrl: runKey.mcpUrl } : {}),
                  ...(sessionId ? { sessionId } : {}),
                  expectExistingWorktree: true,
                  ...(leaseCtx ? { workspaceLease: leaseCtx } : {}),
                  maxSeconds: Math.max(1, Math.min(AGENT_STEP_MAX_SECONDS, Math.ceil(remainingExecMs / 1000))),
                });
                if (execRes.sessionId) {
                  sessionId = execRes.sessionId;
                }

                if (step.verifyCommands && step.verifyCommands.length > 0) {
                  const verifyRes = await deps.sandboxProvider.verify(activeHandle, {
                    workspaceKey,
                    commands: step.verifyCommands,
                    ...(step.verifyCwd ? { cwd: step.verifyCwd } : {}),
                    ...(leaseCtx ? { workspaceLease: leaseCtx } : {}),
                  });
                  if (!verifyRes.passed) {
                    throw new Error(`verify failed: ${verifyRes.errorOutput ?? verifyRes.failedCommand ?? 'unknown'}`);
                  }
                }

                const revoked = await deps.orchestrator.revokeRunKey({ runId });
                const stepTokens = Math.max(0, revoked.usedTokens - previousAgentRunTokens);
                previousAgentRunTokens = Math.max(previousAgentRunTokens, revoked.usedTokens);
                totalUsedTokens += stepTokens;
                const callsUsage = await deps.orchestrator.runToolCallCount({ runId });
                const stepCalls = Math.max(0, callsUsage.calls - previousRunToolCalls);
                previousRunToolCalls = callsUsage.calls;
                totalToolCalls += stepCalls;

                return {
                  stepId: step.id,
                  title: step.title,
                  kind: 'agent',
                  ...(step.entityRef ? { entityRef: step.entityRef } : {}),
                  status: 'completed',
                  summary: execRes.summary,
                  output: execRes,
                  usedTokens: stepTokens,
                  toolCalls: stepCalls,
                  durationMs: Math.max(0, now() - stepStart),
                };
              } catch (error) {
                const revoked = await nonCancellable(() =>
                  deps.orchestrator.revokeRunKey({ runId }).catch(() => ({ usedTokens: previousAgentRunTokens })),
                );
                const stepTokens = Math.max(0, revoked.usedTokens - previousAgentRunTokens);
                previousAgentRunTokens = Math.max(previousAgentRunTokens, revoked.usedTokens);
                totalUsedTokens += stepTokens;
                const callsUsage = await nonCancellable(() =>
                  deps.orchestrator.runToolCallCount({ runId }).catch(() => ({ calls: previousRunToolCalls, bytes: 0 })),
                );
                const stepCalls = Math.max(0, callsUsage.calls - previousRunToolCalls);
                previousRunToolCalls = callsUsage.calls;
                totalToolCalls += stepCalls;
                throw error;
              }
            }

            // --- step.kind === 'workflow': invoke via invokeTarget ---
            const wfStep: DelegationWorkflowStep = step;
            const childWorkflowId = `${workflowId}/step-${idx + 1}-${wfStep.id}`;
            const childInput: Record<string, unknown> = { ...wfStep.input };
            if (wfStep.target.passWorkspaceLease && workspaceId && workspaceLeaseId) {
              if (!sandboxHandle) {
                let prepKey: RunKey | undefined;
                try {
                  if (workspaceSnapshotUrl || workspaceHeartbeatUrl) {
                    prepKey = await deps.orchestrator.issueRunKey({
                      runId,
                      ttlSeconds: SNAPSHOT_KEY_TTL_SECONDS,
                      maxTokens: 0,
                    });
                  }
                  const leaseCtx = prepKey ? buildLeaseContext(prepKey) : undefined;
                  const createdHandle = await deps.sandboxProvider.create({
                    workspaceKey,
                    taskId: `${delegationId}-chain`,
                    scratch: true,
                    workspaceId,
                    ...(workspaceSnapshotUrl ? { snapshotUrl: workspaceSnapshotUrl } : {}),
                    ...(prepKey ? { runKey: prepKey.key } : {}),
                    ...(leaseCtx ? { workspaceLease: leaseCtx } : {}),
                  });
                  sandboxHandle = createdHandle;
                  if (createdHandle.opencodeSessionId && !sessionId) {
                    sessionId = createdHandle.opencodeSessionId;
                  }
                  await heartbeatLeaseNow(undefined, createdHandle);
                } finally {
                  if (prepKey) {
                    await nonCancellable(() => deps.orchestrator.revokeRunKey({ runId }).catch(() => {}));
                  }
                }
              }
              const existingWorkspace =
                typeof childInput.workspace === 'object' && childInput.workspace !== null
                  ? (childInput.workspace as Record<string, unknown>)
                  : {};
              childInput.workspace = {
                ...existingWorkspace,
                workspaceId,
                leaseId: workspaceLeaseId,
                ...(!childInput.repo && !childInput.baseBranch && existingWorkspace.scratch === undefined
                  ? { scratch: true }
                  : {}),
                ...(sandboxHandle ? { existingHandle: sandboxHandle } : {}),
                ...(sessionId ? { sessionId } : {}),
              };
            }
            if ((rawInput.delegation || effectiveVerified) && childInput.delegation === undefined) {
              // Mint a fresh child-bound grant and (when present) re-encrypted child-bound
              // JWE ticket rather than forwarding the parent's single-use grant or ticket.
              const prepared = deps.orchestrator.prepareChildDelegation
                ? await deps.orchestrator.prepareChildDelegation({
                    parentRunId: runId,
                    childWorkflowId,
                    owner,
                    approvedBy: rawInput.delegation?.approvedBy,
                    verified: effectiveVerified,
                  })
                : undefined;
              childInput.delegation = {
                requestedBy: owner,
                ...(rawInput.delegation?.approvedBy ? { approvedBy: rawInput.delegation.approvedBy } : {}),
                ...(prepared?.grant ? { grant: prepared.grant } : {}),
                ...(prepared?.ticket ? { ticket: prepared.ticket } : {}),
              };
            }

            const childOutput = await invokeTarget(wfStep.target, childInput, {
              workflowId: childWorkflowId,
            });
            const usage = extractChildUsage(childOutput);
            totalUsedTokens += usage.usedTokens;
            totalToolCalls += usage.toolCalls;

            return {
              stepId: wfStep.id,
              title: wfStep.title,
              kind: 'workflow',
              entityRef: wfStep.entityRef,
              status: 'completed',
              ...(usage.summary ? { summary: usage.summary } : {}),
              output: childOutput,
              usedTokens: usage.usedTokens,
              toolCalls: usage.toolCalls,
              durationMs: Math.max(0, now() - stepStart),
            };
          });

          timerScope.cancel();
          await timerPromise.catch(() => {});
          elapsedExecutionMs += Math.max(0, now() - stepStart);
          activeStepScope = undefined;

          stepOutcomes.push(outcome);
          consecutiveFailures = 0;

          if (totalUsedTokens >= limits.maxTokens) {
            terminalStatus = 'failed';
            terminalReason = 'token_budget_exceeded';
            break;
          }
          if (totalToolCalls >= limits.maxToolCalls) {
            terminalStatus = 'failed';
            terminalReason = 'tool_call_budget_exceeded';
            break;
          }
        } catch (error) {
          timerScope.cancel();
          await timerPromise.catch(() => {});
          elapsedExecutionMs += Math.max(0, now() - stepStart);
          activeStepScope = undefined;

          if (timedOutExecution) {
            terminalStatus = 'timed_out';
            terminalReason = 'execution_timeout';
            stepOutcomes.push({
              stepId: step.id,
              title: step.title,
              kind: step.kind,
              ...(step.entityRef ? { entityRef: step.entityRef } : {}),
              status: 'failed',
              error: 'execution timeout reached',
              usedTokens: 0,
              toolCalls: 0,
              durationMs: Math.max(0, now() - stepStart),
            });
            break;
          }

          const stopNow = getStopRequested();
          if (stopNow) {
            terminalStatus = 'stopped';
            terminalReason = stopNow.reason ?? 'stopped_by_user';
            break;
          }

          if (isCancellation(error)) {
            terminalStatus = 'cancelled';
            terminalReason = 'workflow_cancelled';
            throw error;
          }

          if (isWorkspaceLostError(error)) {
            lostWorktreeStepId = step.id;
            stepOutcomes.push({
              stepId: step.id,
              title: step.title,
              kind: step.kind,
              ...(step.entityRef ? { entityRef: step.entityRef } : {}),
              status: 'failed',
              error: `workspace_lost at step "${step.id}": ${errorMessageOf(error)}`,
              usedTokens: 0,
              toolCalls: 0,
              durationMs: Math.max(0, now() - stepStart),
            });
            terminalStatus = 'failed';
            terminalReason = 'workspace_lost';
            break;
          }

          consecutiveFailures += 1;
          stepOutcomes.push({
            stepId: step.id,
            title: step.title,
            kind: step.kind,
            ...(step.entityRef ? { entityRef: step.entityRef } : {}),
            status: 'failed',
            error: errorMessageOf(error),
            usedTokens: 0,
            toolCalls: 0,
            durationMs: Math.max(0, now() - stepStart),
          });

          if (consecutiveFailures >= limits.circuitBreakerThreshold) {
            circuitBreakerTripped = true;
            circuitBreakerTrippedAt = now();
            terminalStatus = 'failed';
            terminalReason = 'circuit_breaker';
            break;
          }
        }
      }

      if (
        terminalStatus === 'completed' &&
        stepOutcomes.length > 0 &&
        stepOutcomes[stepOutcomes.length - 1].status === 'failed'
      ) {
        terminalStatus = 'failed';
        terminalReason = terminalReason ?? 'step_failed';
      }
    }
  } catch (error) {
    if (isCancellation(error) || error instanceof CancelledFailure) {
      terminalStatus = 'cancelled';
      terminalReason = 'workflow_cancelled';
    } else {
      terminalStatus = 'failed';
      terminalReason = errorCodeOf(error) ?? errorMessageOf(error);
    }
    if (isCancellation(error) || error instanceof CancelledFailure) {
      // Allow finally block to run snapshot, finalize, deliver, revoke, and release quota before rethrowing.
      await finalizeChain();
      throw error;
    }
  }

  return finalizeChain();

  async function finalizeChain(): Promise<DelegationFinalResult> {
    if (resultFinalized && finalResult) return finalResult;
    return nonCancellable(async () => {
      // 1. Capture chain-end snapshot (unless worktree was lost) and release workspace lease.
      if (workspaceId && workspaceLeaseId) {
        if (sandboxHandle && !lostWorktreeStepId && workspaceSnapshotUploadUrl && deps.sandboxProvider.snapshot) {
          let snapshotKeyIssued = false;
          try {
            const snapKey = await deps.orchestrator.issueRunKey({
              runId,
              ttlSeconds: SNAPSHOT_KEY_TTL_SECONDS,
              maxTokens: 0,
            });
            snapshotKeyIssued = true;
            const leaseCtx = buildLeaseContext(snapKey);
            const snapped = await deps.sandboxProvider.snapshot(sandboxHandle, {
              workspaceKey,
              workspaceId,
              leaseId: workspaceLeaseId,
              snapshotUploadUrl: workspaceSnapshotUploadUrl,
              runKey: snapKey.key,
              ...(sessionId ? { sessionId } : {}),
              ...(workspaceRepo ? { repo: workspaceRepo } : {}),
              ...(workspaceBaseBranch ? { baseBranch: workspaceBaseBranch } : {}),
              ...(workspaceMaxSnapshotBytes !== undefined ? { maxBytes: workspaceMaxSnapshotBytes } : {}),
              ...(leaseCtx ? { workspaceLease: leaseCtx } : {}),
            });
            await deps.orchestrator.commitWorkspaceSnapshot({
              workspaceId,
              owner,
              leaseId: workspaceLeaseId,
              snapshot: {
                patchRef: snapped.patchRef,
                kind: snapped.kind,
                ...(snapped.baseCommit ? { baseCommit: snapped.baseCommit } : {}),
                ...(snapped.opencodeSessionId ? { opencodeSessionId: snapped.opencodeSessionId } : {}),
                compression: 'gzip',
                createdAt: now(),
              },
              ...(workspaceRepo ? { repo: workspaceRepo } : {}),
              ...(workspaceBaseBranch ? { baseBranch: workspaceBaseBranch } : {}),
            });
          } catch (error) {
            // Snapshot failure keeps the previous committed snapshot intact and still releases lease.
            wfLog.warn('delegation chain-end snapshot failed; keeping previous snapshot', {
              delegationId,
              workspaceId,
              error: errorMessageOf(error),
            });
          } finally {
            if (snapshotKeyIssued) {
              // Revoke the temporary upload key without dropping the offline delegation ticket
              // (which is still needed for result delivery in step 3 before revocation in step 4).
              await deps.orchestrator.revokeRunKey({ runId }).catch(() => {});
            }
          }
        }
        if (sandboxHandle) {
          await deps.sandboxProvider.kill(sandboxHandle).catch(() => {});
        }
        await deps.orchestrator
          .releaseWorkspaceLease({ workspaceId, owner, leaseId: workspaceLeaseId })
          .catch(error => {
            wfLog.warn('delegation workspace lease release failed', {
              delegationId,
              workspaceId,
              error: errorMessageOf(error),
            });
          });
      }

      // 2. Finalize result in query state BEFORE calling result delivery activity
      //    so the receiver can query workflow state and verify the result is finalized while still running.
      const completedCount = stepOutcomes.filter(s => s.status === 'completed').length;
      const summary =
        lostWorktreeStepId
          ? `Delegation failed: worktree lost at step "${lostWorktreeStepId}". Workspace reverted to previous snapshot.`
          : terminalReason
            ? `Delegation ${terminalStatus} (${terminalReason}) after ${completedCount}/${steps.length} step(s).`
            : `Delegation completed ${completedCount}/${steps.length} step(s).`;

      finalResult = {
        delegationId,
        owner,
        status: terminalStatus,
        ...(terminalReason ? { reason: terminalReason } : {}),
        summary,
        ...(workspaceId ? { workspaceId } : {}),
        ...(sessionId ? { sessionId } : {}),
        steps: [...stepOutcomes],
        usedTokens: totalUsedTokens,
        toolCalls: totalToolCalls,
        executionMs: elapsedExecutionMs,
        circuitBreakerTripped,
        ...(circuitBreakerTrippedAt !== undefined ? { circuitBreakerTrippedAt } : {}),
        ...(lostWorktreeStepId ? { lostWorktreeStepId } : {}),
      };
      status = terminalStatus;
      resultFinalized = true;

      // 3. Deliver result to owner BEFORE revoking the offline token.
      if (rawInput.resultDelivery) {
        try {
          const delivered = await deps.orchestrator.deliverDelegationResult({
            runId,
            owner,
            delivery: rawInput.resultDelivery,
            result: finalResult,
          });
          finalResult.resultDelivered = delivered.delivered;
          if (delivered.error) finalResult.deliveryError = delivered.error;
        } catch (error) {
          finalResult.resultDelivered = false;
          finalResult.deliveryError = errorMessageOf(error);
          wfLog.warn('delegation result delivery failed; owner can recover via fallback query', {
            delegationId,
            error: finalResult.deliveryError,
          });
        }
      }

      // 4. Actively revoke the offline token AFTER result delivery.
      if (authAccepted) {
        await deps.orchestrator.revokeDelegationAuth({ runId }).catch(error => {
          wfLog.warn('delegation offline token revocation failed', {
            delegationId,
            error: errorMessageOf(error),
          });
        });
      }

      // 5. Release or cancel quota slot.
      if (!quotaExempt && quotaRequested) {
        if (quotaGranted) {
          await deps.orchestrator
            .releaseQuotaSlot({ quotaWorkflowId, delegationWorkflowId: workflowId })
            .catch(() => {});
        } else {
          await deps.orchestrator
            .cancelQuotaRequest({ quotaWorkflowId, delegationWorkflowId: workflowId })
            .catch(() => {});
        }
      }

      return finalResult;
    });
  }
}
