import {
  DELEGATION_WORKFLOW_TYPE,
  type AddStepResult,
  type DelegationStep,
  type DelegationTarget,
} from '../../domain/delegation/types';
import type { RunStore } from '../../domain/ledger/ports';
import { messageOf } from '../../domain/shared/errorMessage';
import { isRecord } from '../../domain/shared/record';
import type { QuotaWorkflowClient } from '../ports/workflowRuntime';

export class DelegationStepRequestError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'DelegationStepRequestError';
  }
}

export type DelegationAddStepHandler = (runId: string, step: unknown) => Promise<AddStepResult>;

export type DelegationTargetResolver = (
  entityRef: string,
) => Promise<DelegationTarget | undefined> | DelegationTarget | undefined;

/**
 * Orchestrator-side handler used by sandboxed agents (via MCP `delegation_add_step`
 * or `POST /delegation/steps` authenticated by a live run key) to submit a
 * self-added step to the parent `delegationWorkflow`'s `addStep` Update.
 *
 * For `kind: "workflow"` steps, the caller resolves `target` strictly from the
 * confirmed plan's `entityRef -> DelegationTarget` map (or an optional catalog
 * resolver), never trusting arbitrary agent-supplied targets and never allowing
 * `delegationWorkflow` as a nested target. Workflow-level rules (10-step cap,
 * required DoD/entityRef, frozen deny list) remain enforced by the Update validator.
 */
export function createDelegationAddStepHandler(deps: {
  runStore: RunStore;
  quotaClient: QuotaWorkflowClient;
  resolveTarget?: DelegationTargetResolver;
}): DelegationAddStepHandler {
  return async (runId, step) => {
    const { quotaClient, resolveTarget, runStore } = deps;
    if (!quotaClient.executeAddStep) {
      throw new DelegationStepRequestError('delegation addStep client is not configured', 503, 'AddStepNotConfigured');
    }
    const record = await runStore.find(runId, { includeExpired: true });
    const workflowId = trimmed(record?.extra.delegationWorkflowId);
    if (!record || !workflowId) {
      throw new DelegationStepRequestError(
        'run is not associated with an active delegation workflow',
        403,
        'NotADelegationRun',
      );
    }
    if (!isRecord(step)) throw badStep('step must be an object');
    const resolved = step.kind === 'workflow' ? await withConfirmedTarget(step, record, resolveTarget) : step;
    try {
      // The workflow validates the step, so its type is not checked here.
      return await quotaClient.executeAddStep({ workflowId, step: resolved as DelegationStep, addedBy: 'agent' });
    } catch (error) {
      throw refusedByWorkflow(error);
    }
  };
}

/**
 * Always replaces the target with the confirmed or catalog one, so an agent
 * cannot remove the contract or ask for the workspace lease.
 */
async function withConfirmedTarget(
  step: Record<string, unknown>,
  { extra }: { extra: Record<string, unknown> },
  resolveTarget: DelegationTargetResolver | undefined,
): Promise<Record<string, unknown>> {
  const entityRef = trimmed(step.entityRef);
  if (!entityRef) throw badStep('workflow step requires a non-empty entityRef');
  const supplied = isRecord(step.target) ? step.target : {};
  refuseNestedDelegation(supplied.workflowType);

  const confirmed = isRecord(extra.delegationAllowedTargets)
    ? (extra.delegationAllowedTargets as Record<string, DelegationTarget>)
    : {};
  const target = confirmed[entityRef.toLowerCase()] ?? confirmed[entityRef] ?? (await resolveTarget?.(entityRef));
  if (!target) {
    throw badStep(
      `workflow target for entity "${entityRef}" is not present in the confirmed plan or catalog`,
      'UnapprovedWorkflowTarget',
    );
  }
  refuseNestedDelegation(target.workflowType);
  refuseSpoofedTarget(supplied, target, entityRef);
  return { ...step, entityRef: target.entityRef, target: { ...target } };
}

function refuseNestedDelegation(workflowType: unknown): void {
  if (trimmed(workflowType) === DELEGATION_WORKFLOW_TYPE) {
    throw badStep('self-added workflow steps cannot target delegationWorkflow', 'NestedDelegationForbidden');
  }
}

/** An agent may leave target fields out, but a field it does send must match the resolved target. */
function refuseSpoofedTarget(supplied: Record<string, unknown>, target: DelegationTarget, entityRef: string): void {
  const sameRef = (value: string) => value.toLowerCase() === target.entityRef.trim().toLowerCase();
  const checks = {
    workflowType: (value: string) => value === target.workflowType,
    taskQueue: (value: string) => value === target.taskQueue,
    entityRef: sameRef,
  };
  for (const [field, matches] of Object.entries(checks)) {
    const value = trimmed(supplied[field]);
    if (value && !matches(value)) {
      throw badStep(
        `agent-supplied target ${field} "${value}" does not match confirmed target for "${entityRef}"`,
        'TargetSpoofingForbidden',
      );
    }
  }
}

function badStep(message: string, code = 'InvalidStep'): DelegationStepRequestError {
  return new DelegationStepRequestError(message, 400, code);
}

/** The update error wraps the reason that the workflow gave. */
function refusedByWorkflow(error: unknown): DelegationStepRequestError {
  const { message, type } = (error as { cause?: { message?: unknown; type?: unknown } } | undefined)?.cause ?? {};
  const reason = typeof message === 'string' && message ? message : messageOf(error);
  return badStep(reason, typeof type === 'string' && type ? type : 'AddStepRejected');
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
