import { MAX_RUN_COUNT, type AgentRole } from '../shared/constants';
import type { TokenDetail } from '../shared/tokenDetail';
import { isRecord } from '../shared/record';

export const DEFAULT_CIRCUIT_BREAKER_THRESHOLD = 3;
export const DEFAULT_MAX_STEPS = 10;
export const DEFAULT_MAX_TOOL_CALLS = 40;
export const DEFAULT_MAX_TOKENS = 500_000;
export const DEFAULT_MAX_EXECUTION_MS = 2 * 60 * 60 * 1000;

/** Accepted instead of a number for every budget of a delegation, in the input and in the settings. */
export const UNLIMITED = 'unlimited';
/** An unlimited duration ends after one year, which Temporal timers and run records can hold. */
const MAX_DURATION_MS = 365 * 24 * 60 * 60 * 1000;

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
  /** Push the changes of a `coder` step and open a pull or merge request after its checks passed. */
  publishPr?: boolean;
  /** Title of that pull or merge request. Without it, the title the coder wrote is used. */
  prTitle?: string;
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

export type DelegationBudget = 'maxSteps' | 'maxToolCalls' | 'maxTokens' | 'maxExecutionMs';
export type BudgetValue = number | typeof UNLIMITED;

/** Limits as a caller gives them. `normalizeDelegationLimits` turns them into numbers. */
export type DelegationLimitsInput = Partial<Omit<DelegationLimits, DelegationBudget>> &
  Partial<Record<DelegationBudget, BudgetValue>>;

/** Budget ceilings that the operator configured. A missing one keeps its default. */
export type DelegationCeilings = Partial<Record<DelegationBudget, BudgetValue>>;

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
  limits?: DelegationLimitsInput;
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
} & TokenDetail;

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
} & TokenDetail;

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
  /** Input of a `workflow` step, with secrets redacted. */
  input?: unknown;
  /** SHA-256 of the input of a `workflow` step before redaction. */
  inputHash?: string;
  /** Repository that an `agent` step works on. */
  repo?: string;
  /** Base branch of that repository. */
  baseBranch?: string;
  /** True when the orchestrator pushes the changes of an `agent` step and opens a pull or merge request. */
  publishPr?: boolean;
  /** Title of that pull or merge request. */
  prTitle?: string;
  /** True when the step was added after the plan was confirmed. */
  selfAdded?: boolean;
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
} & TokenDetail;

export type ApproveStepInput = {
  stepId: string;
  decision: 'approve' | 'reject';
  reason?: string;
  decidedBy?: string;
  /** When given, must equal `inputHash` of the pending approval. */
  inputHash?: string;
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

export function quotaWorkflowIdFor(owner: string): string {
  return `${QUOTA_WORKFLOW_PREFIX}${owner.trim().toLowerCase()}`;
}

/**
 * Fills in missing limits and applies the ceilings. A ceiling is also the default of its limit.
 * Without `ceilings`, the built-in values apply.
 */
export function normalizeDelegationLimits(
  partial?: DelegationLimitsInput,
  ceilings: DelegationCeilings = {},
): DelegationLimits {
  const given = partial ?? {};
  const budget = (name: DelegationBudget, fallback: number, max: number) =>
    clampLimit(given[name] === UNLIMITED ? max : given[name], toNumber(ceilings[name] ?? fallback, max));
  return {
    maxSteps: budget('maxSteps', DEFAULT_MAX_STEPS, MAX_RUN_COUNT),
    maxToolCalls: budget('maxToolCalls', DEFAULT_MAX_TOOL_CALLS, MAX_RUN_COUNT),
    maxTokens: budget('maxTokens', DEFAULT_MAX_TOKENS, MAX_RUN_COUNT),
    maxExecutionMs: budget('maxExecutionMs', DEFAULT_MAX_EXECUTION_MS, MAX_DURATION_MS),
    approvalTimeoutMs: clampLimit(given.approvalTimeoutMs, DEFAULT_APPROVAL_TIMEOUT_MS),
    circuitBreakerThreshold: clampLimit(given.circuitBreakerThreshold, DEFAULT_CIRCUIT_BREAKER_THRESHOLD),
    denyEntities: readDenyList(given.denyEntities),
  };
}

function toNumber(value: BudgetValue, max: number): number {
  return value === UNLIMITED ? max : Math.min(value, max);
}

function clampLimit(value: unknown, max: number): number {
  if (value === undefined) return max;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`limit must be a positive number (got ${String(value)})`);
  }
  return Math.min(Math.floor(value), max);
}

function readDenyList(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    throw new Error('deny list must be an array of strings');
  }
  return value.map(item => item.trim()).filter(Boolean);
}

/** Matches an exact entity ref, or a prefix when the pattern ends with `*`. */
export function isEntityDenied(entityRef: string | undefined, denyEntities: readonly string[]): boolean {
  if (!entityRef) return false;
  const normalized = entityRef.trim().toLowerCase();
  return denyEntities.some(rawPattern => {
    const pattern = rawPattern.trim().toLowerCase();
    if (!pattern) return false;
    return pattern.endsWith('*') ? normalized.startsWith(pattern.slice(0, -1)) : normalized === pattern;
  });
}

/** The trimmed text, or undefined when it is missing or empty. */
function readText(value: unknown): string | undefined {
  return (typeof value === 'string' && value.trim()) || undefined;
}

export function validateStepDefinition(
  step: unknown,
  limits: DelegationLimits,
  options: { requireDodAndEntityRef?: boolean } = {},
): DelegationStep {
  if (!isRecord(step)) throw new Error('step must be an object');
  const id = readText(step.id);
  const title = readText(step.title);
  if (!id) throw new Error('step.id is required');
  if (!title) throw new Error('step.title is required');

  const entityRef = readText(step.entityRef);
  const dod = readText(step.dod);
  const selfAdded = step.selfAdded === true;
  if (options.requireDodAndEntityRef || selfAdded) {
    if (!dod) throw new Error(`self-added step "${id}" requires a non-empty Definition of Done (dod)`);
    if (!entityRef) throw new Error(`self-added step "${id}" requires a target entityRef`);
  }
  refuseDeniedEntity(entityRef, limits);

  const base = {
    id,
    title,
    ...(entityRef ? { entityRef } : {}),
    ...(dod ? { dod } : {}),
    ...(step.requiresApproval === true ? { requiresApproval: true } : {}),
    ...(selfAdded ? { selfAdded: true } : {}),
  };
  if (step.kind === 'agent') return readAgentStep(step, base);
  if (step.kind === 'workflow') return readWorkflowStep(step, base, limits);
  throw new Error(`step "${id}" kind must be "agent" or "workflow"`);
}

function refuseDeniedEntity(entityRef: string | undefined, limits: DelegationLimits): void {
  if (isEntityDenied(entityRef, limits.denyEntities)) {
    throw new Error(`target entity "${entityRef}" is blocked by the frozen deny list`);
  }
}

function readAgentStep(step: JsonObject, base: DelegationStepBase): DelegationAgentStep {
  const instructions = readText(step.instructions);
  if (!instructions) throw new Error(`agent step "${base.id}" requires non-empty instructions`);
  const { role = 'coder', verifyCommands } = step;
  if (role !== 'researcher' && role !== 'coder') {
    throw new Error(`agent step "${base.id}" role must be "researcher" or "coder"`);
  }
  const repo = readText(step.repo);
  const baseBranch = readText(step.baseBranch);
  const verifyCwd = readText(step.verifyCwd);
  const prTitle = readText(step.prTitle);
  const publishPr = step.publishPr === true;
  if (publishPr && role !== 'coder') {
    throw new Error(`agent step "${base.id}" with publishPr requires role "coder"`);
  }
  if (publishPr && !(repo && baseBranch)) {
    throw new Error(`agent step "${base.id}" with publishPr requires repo and baseBranch`);
  }
  return {
    ...base,
    kind: 'agent',
    instructions,
    role,
    ...(repo ? { repo } : {}),
    ...(baseBranch ? { baseBranch } : {}),
    ...(Array.isArray(verifyCommands)
      ? { verifyCommands: verifyCommands.filter((item): item is string => readText(item) !== undefined) }
      : {}),
    ...(verifyCwd ? { verifyCwd } : {}),
    ...(publishPr ? { publishPr } : {}),
    ...(prTitle ? { prTitle } : {}),
  };
}

function readWorkflowStep(step: JsonObject, base: DelegationStepBase, limits: DelegationLimits): DelegationWorkflowStep {
  const { id } = base;
  const { input, target } = step;
  if (!base.entityRef) throw new Error(`workflow step "${id}" requires entityRef`);
  if (!isRecord(target)) throw new Error(`workflow step "${id}" requires target`);
  const entityRef = readText(target.entityRef) ?? base.entityRef;
  refuseDeniedEntity(entityRef, limits);
  const workflowType = readText(target.workflowType);
  const taskQueue = readText(target.taskQueue);
  if (!workflowType || !taskQueue) {
    throw new Error(`workflow step "${id}" target requires workflowType and taskQueue`);
  }
  if (!isRecord(input)) throw new Error(`workflow step "${id}" requires an input object`);
  const operation = readText(target.operation);
  const contractVersion = readText(target.contractVersion);
  const { contract } = target;
  return {
    ...base,
    kind: 'workflow',
    entityRef,
    target: {
      entityRef,
      workflowType,
      taskQueue,
      ...(operation ? { operation } : {}),
      ...(contractVersion ? { contractVersion } : {}),
      ...(contract && typeof contract === 'object' ? { contract: contract as WorkflowContract } : {}),
      ...(target.passWorkspaceLease === true ? { passWorkspaceLease: true } : {}),
    },
    input,
  };
}

/** A plan is valid for at most 8 hours after it was created. */
export function resolvePlanExpiresAt(
  { createdAt, planExpiresAt }: Pick<DelegationWorkflowInput, 'createdAt' | 'planExpiresAt'>,
  nowMs: number,
): number {
  const created = typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : nowMs;
  const maxDeadline = created + DEFAULT_PLAN_TTL_MS;
  if (planExpiresAt === undefined) return maxDeadline;
  const parsed = typeof planExpiresAt === 'string' ? Date.parse(planExpiresAt) : planExpiresAt;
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
