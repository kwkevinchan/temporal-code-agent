import { messageOf } from '../shared/errorMessage';
import { WorkflowFailure } from '../shared/workflowFailure';
import {
  collectConfirmedWorkflowTargets,
  normalizeDelegationLimits,
  resolvePlanExpiresAt,
  validateStepDefinition,
  type DelegationBrief,
  type DelegationCeilings,
  type DelegationLimits,
  type DelegationStep,
  type DelegationTarget,
  type DelegationWorkflowInput,
} from './types';

/** A checked delegation input with its limits frozen. */
export type DelegationPlan = {
  owner: string;
  workspaceKey: string;
  brief: DelegationBrief;
  limits: DelegationLimits;
  expiresAt: number;
  steps: DelegationStep[];
  /** Workflow targets a person confirmed. Steps an agent adds may only use these. */
  confirmedTargets: Record<string, DelegationTarget>;
};

export function readDelegationPlan(input: DelegationWorkflowInput, nowMs: number): DelegationPlan {
  if (!input || typeof input !== 'object') throw invalidInput('delegation input must be an object');
  const owner = typeof input.owner === 'string' ? input.owner.trim() : '';
  const workspaceKey = typeof input.workspaceKey === 'string' ? input.workspaceKey.trim() : '';
  if (!owner) throw invalidInput('owner is required');
  if (!workspaceKey) throw invalidInput('workspaceKey is required');
  const { brief } = input;
  if (!brief || typeof brief.instructions !== 'string' || !brief.instructions.trim()) {
    throw invalidInput('brief.instructions is required');
  }
  const { limits, expiresAt } = readLimits(input, nowMs);
  const steps = readSteps(input.steps, limits);
  const delivery = input.resultDelivery;
  if (delivery && overridesBackstageUrl(delivery)) {
    throw invalidInput('resultDelivery cannot override orchestrator backstageBaseUrl or backstageAuthUrl');
  }
  return {
    owner,
    workspaceKey,
    brief,
    limits,
    expiresAt,
    steps,
    confirmedTargets: collectConfirmedWorkflowTargets(steps),
  };
}

/** The Backstage URLs come only from the orchestrator configuration. */
export function overridesBackstageUrl(delivery: object): boolean {
  const { backstageBaseUrl, backstageAuthUrl } = delivery as Record<string, unknown>;
  return backstageBaseUrl !== undefined || backstageAuthUrl !== undefined;
}

function invalidInput(message: string): WorkflowFailure {
  return new WorkflowFailure(message, 'InvalidDelegationInput');
}

/**
 * Why the agent steps of a plan cannot share the one sandbox of a chain; undefined when they can.
 * The first agent step decides the repository of that sandbox, and a step with `publishPr` pushes
 * every change in it.
 */
export function sandboxConflictOf(steps: readonly DelegationStep[]): string | undefined {
  return repoConflictOf(steps) ?? baseBranchConflictOf(steps);
}

/** The part of `sandboxConflictOf` about repositories and `publishPr`. */
export function repoConflictOf(steps: readonly DelegationStep[]): string | undefined {
  const agentSteps = steps.filter(step => step.kind === 'agent');
  if (new Set(agentSteps.flatMap(step => step.repo ?? [])).size > 1) {
    return 'agent steps of one delegation share one sandbox and cannot use more than one repo';
  }
  const publishing = agentSteps.filter(step => step.publishPr);
  if (publishing.length > 1) return 'a delegation can have only one agent step with publishPr';
  if (publishing.length === 1 && agentSteps.slice(0, agentSteps.indexOf(publishing[0])).some(step => !step.repo)) {
    return `agent step "${publishing[0].id}" with publishPr requires repo on every agent step before it`;
  }
  return undefined;
}

/**
 * The part of `sandboxConflictOf` about base branches. The sandbox is cloned from one base branch,
 * so a step with `repo` needs a `baseBranch` unless an earlier step already gave one.
 */
export function baseBranchConflictOf(steps: readonly DelegationStep[]): string | undefined {
  const repoSteps = steps.filter(step => step.kind === 'agent').filter(step => step.repo);
  if (new Set(repoSteps.flatMap(step => step.baseBranch ?? [])).size > 1) {
    return 'agent steps of one delegation share one sandbox and cannot use more than one baseBranch';
  }
  const [first] = repoSteps;
  if (first && !first.baseBranch) return `agent step "${first.id}" with repo requires baseBranch`;
  return undefined;
}

export const PLAN_TOO_LONG = 'StepBudgetExceeded';

/**
 * Applies the ceilings of the operator, which the workflow gets from its first activity, and
 * checks the number of steps against them.
 */
export function applyCeilings(plan: DelegationPlan, input: DelegationWorkflowInput, ceilings?: DelegationCeilings): void {
  if (ceilings) Object.assign(plan.limits, normalizeDelegationLimits(input.limits, ceilings));
  const { limits, steps } = plan;
  if (steps.length <= limits.maxSteps) return;
  throw new WorkflowFailure(
    `plan has ${steps.length} steps, exceeding maxSteps (${limits.maxSteps})`,
    PLAN_TOO_LONG,
  );
}

function readLimits(input: DelegationWorkflowInput, nowMs: number): { limits: DelegationLimits; expiresAt: number } {
  try {
    return { limits: normalizeDelegationLimits(input.limits), expiresAt: resolvePlanExpiresAt(input, nowMs) };
  } catch (error) {
    throw invalidInput(messageOf(error));
  }
}

function readSteps(rawSteps: unknown, limits: DelegationLimits): DelegationStep[] {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) throw invalidInput('steps must be a non-empty array');
  const steps: DelegationStep[] = [];
  for (const rawStep of rawSteps) {
    const step = parseStep(rawStep, limits, 'InvalidDelegationPlan');
    if (steps.some(({ id }) => id === step.id)) {
      throw new WorkflowFailure(`duplicate step id "${step.id}"`, 'InvalidDelegationPlan');
    }
    steps.push(step);
  }
  return steps;
}

/** Reads a step that an agent wants to add. It needs a Definition of Done and an entity ref. */
export function parseSelfAddedStep(step: object, limits: DelegationLimits): DelegationStep {
  return parseStep({ ...step, selfAdded: true }, limits, 'InvalidStep');
}

function parseStep(step: unknown, limits: DelegationLimits, failureType: string): DelegationStep {
  try {
    return validateStepDefinition(step, limits);
  } catch (error) {
    throw new WorkflowFailure(messageOf(error), failureType);
  }
}
