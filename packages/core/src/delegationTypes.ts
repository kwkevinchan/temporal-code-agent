import { defineQuery, defineSignal, defineUpdate } from '@temporalio/workflow';
import type { AgentRole } from './domain/shared/constants';

export const DEFAULT_CIRCUIT_BREAKER_THRESHOLD = 3;
export const DEFAULT_MAX_STEPS = 10;
export const DEFAULT_MAX_TOOL_CALLS = 40;
export const DEFAULT_MAX_TOKENS = 100_000;
export const DEFAULT_MAX_EXECUTION_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_APPROVAL_TIMEOUT_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_PLAN_TTL_MS = 8 * 60 * 60 * 1000;
export const DEFAULT_MAX_CONCURRENT_PER_USER = 2;

export const QUOTA_WORKFLOW_PREFIX = 'delegation-quota:';
export const DELEGATION_WORKFLOW_TYPE = 'delegationWorkflow';

export type JsonObject = Record<string, unknown>;

export type WorkflowContractOperation = {
  name: string;
  description?: string;
  inputSchema?: JsonObject;
  outputSchema?: JsonObject;
};

export type WorkflowContract = {
  version: string;
  operations: WorkflowContractOperation[];
};

export type DelegationTarget = {
  /** Catalog entity reference of the target workflow (for example `temporalworkflow:default/code-agent`). */
  entityRef: string;
  /** Temporal workflow type name to invoke. */
  workflowType: string;
  /** Temporal task queue where the target workflow runs. */
  taskQueue: string;
  /** Contract operation name to validate against (defaults to `'execute'` or first operation). */
  operation?: string;
  /** Optional frozen contract version recorded at plan confirmation. */
  contractVersion?: string;
  /** Optional versioned JSON Schema contract frozen from the target entity. */
  contract?: WorkflowContract;
  /**
   * When true, passes the delegation chain's shared workspace id, active lease id,
   * sandbox handle, and OpenCode session id into the child workflow input.
   */
  passWorkspaceLease?: boolean;
};

export type DelegationAttachment = {
  name: string;
  content?: string;
  url?: string;
};

export type DelegationBrief = {
  instructions: string;
  userMessage?: string;
  memorySnippets?: string[];
  attachments?: DelegationAttachment[];
  skills?: string[];
};

export type DelegationStepBase = {
  id: string;
  title: string;
  /** Entity reference displayed on the confirmation card and checked against `limits.denyEntities`. */
  entityRef?: string;
  /** Definition of Done — required for all agent self-added steps. */
  dod?: string;
  /** When true, workflow pauses for an `approveStep` Update before executing this step. */
  requiresApproval?: boolean;
  /** True when added dynamically after initial confirmation. */
  selfAdded?: boolean;
};

export type DelegationAgentStep = DelegationStepBase & {
  kind: 'agent';
  instructions: string;
  role?: AgentRole;
  repo?: string;
  baseBranch?: string;
  verifyCommands?: string[];
  verifyCwd?: string;
};

export type DelegationWorkflowStep = DelegationStepBase & {
  kind: 'workflow';
  entityRef: string;
  target: DelegationTarget;
  input: Record<string, unknown>;
};

export type DelegationStep = DelegationAgentStep | DelegationWorkflowStep;

export type DelegationLimits = {
  maxSteps: number;
  maxToolCalls: number;
  maxTokens: number;
  maxExecutionMs: number;
  approvalTimeoutMs: number;
  circuitBreakerThreshold: number;
  denyEntities: string[];
};

export type DelegationAuthInput = {
  requestedBy?: string;
  approvedBy?: string;
  grant?: string;
  /**
   * JWE compact ciphertext holding the offline refresh token (encrypted with `TOKEN_EXCHANGE_KEY`).
   * Plaintext offline tokens must never be passed in workflow input.
   */
  ticket?: string;
};

export type DelegationQuotaOptions = {
  /** Override the quota workflow id (defaults to `delegation-quota:<owner>`). */
  workflowId?: string;
  /** Max concurrent active chains for this user (defaults to orchestrator DELEGATION_MAX_CONCURRENT_PER_USER). */
  maxConcurrent?: number;
  /** Proactive report chains do not consume a user concurrency slot. */
  exempt?: boolean;
};

export type DelegationResultDeliveryConfig = {
  /** Backstage plugin id hosting the result delivery action (defaults to `ai-chat`). */
  pluginId?: string;
  /** Backstage action id (defaults to `deliver-delegation-result`). */
  actionId?: string;
  /** Owner's conversation id to deliver the report into. */
  conversationId: string;
};

export type DelegationWorkflowInput = {
  delegationId?: string;
  /** Verified owner entity ref (for example `user:default/alice`). */
  owner: string;
  workspaceKey: string;
  brief: DelegationBrief;
  workspace?: {
    workspaceId?: string;
    scratch?: boolean;
  };
  steps: DelegationStep[];
  /** Limits and deny lists frozen at confirmation time. */
  limits?: Partial<DelegationLimits>;
  /** Plan expiration deadline (ISO string or epoch ms); clamped to at most 8 hours from `createdAt`. */
  planExpiresAt?: string | number;
  /** Plan creation timestamp (epoch ms); defaults to workflow start time. */
  createdAt?: number;
  delegation?: DelegationAuthInput;
  quota?: DelegationQuotaOptions;
  resultDelivery?: DelegationResultDeliveryConfig;
};

export type DelegationStepOutcome = {
  stepId: string;
  title: string;
  kind: DelegationStep['kind'];
  entityRef?: string;
  status: 'completed' | 'failed' | 'rejected' | 'skipped';
  summary?: string;
  output?: unknown;
  error?: string;
  usedTokens: number;
  toolCalls: number;
  durationMs: number;
};

export type DelegationRunStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'cancelled'
  | 'timed_out'
  | 'expired';

export type DelegationFinalResult = {
  delegationId: string;
  owner: string;
  status: Exclude<DelegationRunStatus, 'queued' | 'running' | 'waiting_approval'>;
  reason?: string;
  summary: string;
  workspaceId?: string;
  sessionId?: string;
  steps: DelegationStepOutcome[];
  usedTokens: number;
  toolCalls: number;
  executionMs: number;
  circuitBreakerTripped: boolean;
  circuitBreakerTrippedAt?: number;
  lostWorktreeStepId?: string;
  resultDelivered?: boolean;
  deliveryError?: string;
};

export type AppendedUserMessage = {
  message: string;
  from?: string;
  sentAt: string;
};

export type PendingApprovalState = {
  stepId: string;
  title: string;
  entityRef?: string;
  dod?: string;
  requestedAt: number;
  expiresAt: number;
};

export type DelegationStatusSnapshot = {
  delegationId: string;
  owner: string;
  status: DelegationRunStatus;
  workspaceId?: string;
  sessionId?: string;
  queuedForQuota: boolean;
  waitingForApproval?: PendingApprovalState;
  currentStepIndex: number;
  totalSteps: number;
  completedSteps: number;
  failedSteps: number;
  consecutiveFailures: number;
  circuitBreakerTripped: boolean;
  circuitBreakerTrippedAt?: number;
  usedTokens: number;
  toolCalls: number;
  executionMs: number;
  planExpiresAt: number;
  appendedMessages: AppendedUserMessage[];
  resultFinalized: boolean;
  finalResult?: DelegationFinalResult;
};

export type ApproveStepInput = {
  stepId: string;
  decision: 'approve' | 'reject';
  reason?: string;
  decidedBy?: string;
};

export type ApproveStepResult = {
  accepted: true;
  stepId: string;
  decision: 'approve' | 'reject';
};

export type AddStepInput = {
  step: DelegationStep;
  addedBy?: string;
};

export type AddStepResult = {
  accepted: true;
  stepId: string;
  totalSteps: number;
};

export type AppendMessageInput = {
  message: string;
  from?: string;
  sentAt?: string;
};

export type AppendMessageResult = {
  accepted: true;
  totalMessages: number;
};

export type StopDelegationInput = {
  reason?: string;
  stoppedBy?: string;
};

export type StopDelegationResult = {
  accepted: true;
};

export type QuotaSlotGrantedSignal = {
  grantedAt: number;
};

export type UserQuotaWorkflowInput = {
  owner: string;
  maxConcurrent?: number;
  active?: string[];
  queue?: string[];
};

export type QuotaRequestSignal = {
  delegationWorkflowId: string;
  owner: string;
  maxConcurrent?: number;
};

export type QuotaReleaseSignal = {
  delegationWorkflowId: string;
};

export type UserQuotaState = {
  owner: string;
  maxConcurrent: number;
  active: string[];
  queue: string[];
};

// --- Delegation workflow Temporal messages (Updates + Queries + Signals) ---

export const approveStep = defineUpdate<ApproveStepResult, [ApproveStepInput]>('approveStep');
export const addStep = defineUpdate<AddStepResult, [AddStepInput]>('addStep');
export const appendMessage = defineUpdate<AppendMessageResult, [AppendMessageInput]>('appendMessage');
export const stopDelegation = defineUpdate<StopDelegationResult, [StopDelegationInput]>('stopDelegation');
export const delegationStatus = defineQuery<DelegationStatusSnapshot>('delegationStatus');
export const quotaSlotGranted = defineSignal<[QuotaSlotGrantedSignal]>('quotaSlotGranted');

// --- Per-user quota workflow Temporal messages (Signals + Queries) ---

export const requestQuotaSlot = defineSignal<[QuotaRequestSignal]>('requestQuotaSlot');
export const releaseQuotaSlot = defineSignal<[QuotaReleaseSignal]>('releaseQuotaSlot');
export const cancelQuotaRequest = defineSignal<[QuotaReleaseSignal]>('cancelQuotaRequest');
export const quotaState = defineQuery<UserQuotaState>('quotaState');

export function quotaWorkflowIdFor(owner: string): string {
  return `${QUOTA_WORKFLOW_PREFIX}${owner.trim().toLowerCase()}`;
}

export function normalizeDelegationLimits(partial?: Partial<DelegationLimits>): DelegationLimits {
  const positiveInt = (value: unknown, fallback: number, max: number): number => {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new Error(`limit must be a positive number (got ${String(value)})`);
    }
    return Math.min(Math.floor(value), max);
  };
  const stringList = (value: unknown): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
      throw new Error('deny list must be an array of strings');
    }
    return value.map(item => item.trim()).filter(Boolean);
  };
  return {
    maxSteps: positiveInt(partial?.maxSteps, DEFAULT_MAX_STEPS, DEFAULT_MAX_STEPS),
    maxToolCalls: positiveInt(partial?.maxToolCalls, DEFAULT_MAX_TOOL_CALLS, DEFAULT_MAX_TOOL_CALLS),
    maxTokens: positiveInt(partial?.maxTokens, DEFAULT_MAX_TOKENS, DEFAULT_MAX_TOKENS),
    maxExecutionMs: positiveInt(partial?.maxExecutionMs, DEFAULT_MAX_EXECUTION_MS, DEFAULT_MAX_EXECUTION_MS),
    approvalTimeoutMs: positiveInt(
      partial?.approvalTimeoutMs,
      DEFAULT_APPROVAL_TIMEOUT_MS,
      DEFAULT_APPROVAL_TIMEOUT_MS,
    ),
    circuitBreakerThreshold: positiveInt(
      partial?.circuitBreakerThreshold,
      DEFAULT_CIRCUIT_BREAKER_THRESHOLD,
      DEFAULT_CIRCUIT_BREAKER_THRESHOLD,
    ),
    denyEntities: stringList(partial?.denyEntities),
  };
}

export function isEntityDenied(entityRef: string | undefined, denyEntities: readonly string[]): boolean {
  if (!entityRef || denyEntities.length === 0) return false;
  const normalized = entityRef.trim().toLowerCase();
  for (const rawPattern of denyEntities) {
    const pattern = rawPattern.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern === '*') return true;
    if (pattern.endsWith('*')) {
      if (normalized.startsWith(pattern.slice(0, -1))) return true;
    } else if (normalized === pattern) {
      return true;
    }
  }
  return false;
}

export function validateStepDefinition(
  step: unknown,
  limits: DelegationLimits,
  options: { requireDodAndEntityRef?: boolean } = {},
): DelegationStep {
  if (typeof step !== 'object' || step === null || Array.isArray(step)) {
    throw new Error('step must be an object');
  }
  const rec = step as Record<string, unknown>;
  const id = typeof rec.id === 'string' ? rec.id.trim() : '';
  const title = typeof rec.title === 'string' ? rec.title.trim() : '';
  if (!id) throw new Error('step.id is required');
  if (!title) throw new Error('step.title is required');

  const entityRef = typeof rec.entityRef === 'string' && rec.entityRef.trim() ? rec.entityRef.trim() : undefined;
  const dod = typeof rec.dod === 'string' && rec.dod.trim() ? rec.dod.trim() : undefined;
  const selfAdded = rec.selfAdded === true;

  if ((options.requireDodAndEntityRef || selfAdded) && !dod) {
    throw new Error(`self-added step "${id}" requires a non-empty Definition of Done (dod)`);
  }
  if ((options.requireDodAndEntityRef || selfAdded) && !entityRef) {
    throw new Error(`self-added step "${id}" requires a target entityRef`);
  }
  if (isEntityDenied(entityRef, limits.denyEntities)) {
    throw new Error(`target entity "${entityRef}" is blocked by the frozen deny list`);
  }

  if (rec.kind === 'agent') {
    const instructions = typeof rec.instructions === 'string' ? rec.instructions.trim() : '';
    if (!instructions) throw new Error(`agent step "${id}" requires non-empty instructions`);
    const role = rec.role === undefined ? 'coder' : rec.role === 'researcher' || rec.role === 'coder' ? rec.role : null;
    if (!role) throw new Error(`agent step "${id}" role must be "researcher" or "coder"`);
    return {
      kind: 'agent',
      id,
      title,
      instructions,
      role,
      ...(entityRef ? { entityRef } : {}),
      ...(dod ? { dod } : {}),
      ...(rec.requiresApproval === true ? { requiresApproval: true } : {}),
      ...(selfAdded ? { selfAdded: true } : {}),
      ...(typeof rec.repo === 'string' && rec.repo.trim() ? { repo: rec.repo.trim() } : {}),
      ...(typeof rec.baseBranch === 'string' && rec.baseBranch.trim() ? { baseBranch: rec.baseBranch.trim() } : {}),
      ...(Array.isArray(rec.verifyCommands)
        ? { verifyCommands: rec.verifyCommands.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) }
        : {}),
      ...(typeof rec.verifyCwd === 'string' && rec.verifyCwd.trim() ? { verifyCwd: rec.verifyCwd.trim() } : {}),
    };
  }

  if (rec.kind === 'workflow') {
    if (!entityRef) throw new Error(`workflow step "${id}" requires entityRef`);
    const target = rec.target as Record<string, unknown> | undefined;
    if (!target || typeof target !== 'object' || Array.isArray(target)) {
      throw new Error(`workflow step "${id}" requires target`);
    }
    const targetEntityRef =
      typeof target.entityRef === 'string' && target.entityRef.trim() ? target.entityRef.trim() : entityRef;
    if (isEntityDenied(targetEntityRef, limits.denyEntities)) {
      throw new Error(`target entity "${targetEntityRef}" is blocked by the frozen deny list`);
    }
    const workflowType = typeof target.workflowType === 'string' ? target.workflowType.trim() : '';
    const taskQueue = typeof target.taskQueue === 'string' ? target.taskQueue.trim() : '';
    if (!workflowType || !taskQueue) {
      throw new Error(`workflow step "${id}" target requires workflowType and taskQueue`);
    }
    const input = rec.input;
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new Error(`workflow step "${id}" requires an input object`);
    }
    return {
      kind: 'workflow',
      id,
      title,
      entityRef: targetEntityRef,
      target: {
        entityRef: targetEntityRef,
        workflowType,
        taskQueue,
        ...(typeof target.operation === 'string' && target.operation.trim() ? { operation: target.operation.trim() } : {}),
        ...(typeof target.contractVersion === 'string' && target.contractVersion.trim()
          ? { contractVersion: target.contractVersion.trim() }
          : {}),
        ...(target.contract && typeof target.contract === 'object' ? { contract: target.contract as WorkflowContract } : {}),
        ...(target.passWorkspaceLease === true ? { passWorkspaceLease: true } : {}),
      },
      input: input as Record<string, unknown>,
      ...(dod ? { dod } : {}),
      ...(rec.requiresApproval === true ? { requiresApproval: true } : {}),
      ...(selfAdded ? { selfAdded: true } : {}),
    };
  }

  throw new Error(`step "${id}" kind must be "agent" or "workflow"`);
}

export function resolvePlanExpiresAt(input: Pick<DelegationWorkflowInput, 'createdAt' | 'planExpiresAt'>, nowMs: number): number {
  const createdAt =
    typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) ? input.createdAt : nowMs;
  const maxDeadline = createdAt + DEFAULT_PLAN_TTL_MS;
  if (input.planExpiresAt === undefined) return maxDeadline;
  const parsed =
    typeof input.planExpiresAt === 'number'
      ? input.planExpiresAt
      : typeof input.planExpiresAt === 'string'
        ? Date.parse(input.planExpiresAt)
        : Number.NaN;
  if (!Number.isFinite(parsed)) {
    throw new Error('planExpiresAt must be a valid timestamp or ISO-8601 date string');
  }
  return Math.min(parsed, maxDeadline);
}

/**
 * Extracts the confirmed `entityRef -> DelegationTarget` map from an initial
 * confirmed plan, excluding any nested `delegationWorkflow` target. Used by
 * orchestrator-side agent `addStep` callers so self-added `kind: "workflow"`
 * steps can only target entities already resolved from the confirmed plan,
 * rather than agent-supplied arbitrary workflow types.
 */
export function collectConfirmedWorkflowTargets(steps: readonly DelegationStep[]): Record<string, DelegationTarget> {
  const targets: Record<string, DelegationTarget> = {};
  for (const step of steps) {
    if (step.kind !== 'workflow') continue;
    if (step.target.workflowType.trim() === DELEGATION_WORKFLOW_TYPE) continue;
    const key = step.entityRef.trim().toLowerCase();
    if (!key || key in targets) continue;
    targets[key] = step.target;
  }
  return targets;
}
