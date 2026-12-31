import { parseSelfAddedStep, sandboxConflictOf } from '../../domain/delegation/plan';
import type {
  AddStepInput,
  AddStepResult,
  AppendMessageInput,
  AppendMessageResult,
  ApproveStepInput,
  ApproveStepResult,
  StopDelegationInput,
  StopDelegationResult,
} from '../../domain/delegation/types';
import { WorkflowFailure } from '../../domain/shared/workflowFailure';
import type { DelegationRun } from './delegationRun';

/** Registers the query, the quota signal and the validated updates of a delegation. */
export function registerDelegationHandlers(run: DelegationRun): void {
  const { runtime } = run;
  runtime.setHandler({ type: 'query', name: 'delegationStatus' }, () => run.snapshot());
  runtime.setHandler({ type: 'signal', name: 'quotaSlotGranted' }, () => {
    run.quotaGranted = true;
  });
  runtime.setHandler({ type: 'update', name: 'approveStep' }, (payload: ApproveStepInput) => approve(run, payload), {
    validator: payload => checkApproval(run, payload),
  });
  runtime.setHandler({ type: 'update', name: 'addStep' }, (payload: AddStepInput) => addStep(run, payload), {
    validator: payload => checkNewStep(run, payload),
  });
  runtime.setHandler(
    { type: 'update', name: 'appendMessage' },
    (payload: AppendMessageInput) => appendMessage(run, payload),
    { validator: payload => checkMessage(run, payload) },
  );
  runtime.setHandler({ type: 'update', name: 'stopDelegation' }, (payload?: StopDelegationInput) => stop(run, payload), {
    validator: payload => checkStop(run, payload),
  });
}

function checkApproval({ approvalDecision, waitingForApproval }: DelegationRun, payload: ApproveStepInput): void {
  if (!waitingForApproval) {
    throw new WorkflowFailure('delegation is not currently waiting for step approval', 'NotWaitingForApproval');
  }
  if (approvalDecision) {
    throw new WorkflowFailure('current pending approval has already been decided', 'ApprovalAlreadyDecided');
  }
  if (!payload || typeof payload !== 'object') {
    throw new WorkflowFailure('approval payload must be an object', 'InvalidApproval');
  }
  const { stepId } = waitingForApproval;
  if (typeof payload.stepId !== 'string' || payload.stepId.trim() !== stepId) {
    throw new WorkflowFailure(`stepId does not match pending approval "${stepId}"`, 'StepIdMismatch');
  }
  if (payload.decision !== 'approve' && payload.decision !== 'reject') {
    throw new WorkflowFailure('decision must be "approve" or "reject"', 'InvalidApproval');
  }
  if (payload.inputHash !== undefined && payload.inputHash !== waitingForApproval.inputHash) {
    throw new WorkflowFailure(`inputHash does not match pending approval "${stepId}"`, 'InputHashMismatch');
  }
}

function approve(run: DelegationRun, payload: ApproveStepInput): ApproveStepResult {
  const { decision } = payload;
  const stepId = payload.stepId.trim();
  const reason = payload.reason?.trim();
  const decidedBy = payload.decidedBy?.trim();
  run.approvalDecision = { stepId, decision, ...(reason ? { reason } : {}), ...(decidedBy ? { decidedBy } : {}) };
  return { accepted: true, stepId, decision };
}

function checkNotEnded({ finalResult, stopRequested }: DelegationRun, action: string): void {
  if (finalResult || stopRequested) {
    throw new WorkflowFailure(`cannot ${action} after delegation has ended`, 'DelegationEnded');
  }
}

function checkNewStep(run: DelegationRun, payload: AddStepInput): void {
  const { limits } = run.plan;
  checkNotEnded(run, 'add steps');
  if (!payload || typeof payload !== 'object' || !payload.step) {
    throw new WorkflowFailure('addStep requires a step payload', 'InvalidStep');
  }
  if (run.steps.length >= limits.maxSteps) {
    throw new WorkflowFailure(`step budget reached (${limits.maxSteps} max steps)`, 'StepBudgetExceeded');
  }
  const step = parseSelfAddedStep(payload.step, limits);
  if (run.steps.some(({ id }) => id === step.id)) {
    throw new WorkflowFailure(`duplicate step id "${step.id}"`, 'DuplicateStepId');
  }
  // Only an agent step uses the sandbox, so only an agent step can add a conflict.
  const conflict = step.kind === 'agent' ? sandboxConflictOf([...run.steps, step]) : undefined;
  if (conflict) throw new WorkflowFailure(conflict, 'InvalidDelegationPlan');
}

function addStep({ limitsCoverAgentStepsOnly, plan, steps }: DelegationRun, payload: AddStepInput): AddStepResult {
  const step = parseSelfAddedStep(payload.step, plan.limits);
  // A workflow and a step with `publishPr` write outside the sandbox, and nobody saw this step when
  // the plan was confirmed.
  if (limitsCoverAgentStepsOnly && (step.kind === 'workflow' || step.publishPr)) step.requiresApproval = true;
  steps.push(step);
  return { accepted: true, stepId: step.id, totalSteps: steps.length };
}

function checkMessage(run: DelegationRun, payload: AppendMessageInput): void {
  checkNotEnded(run, 'append message');
  if (!payload || typeof payload.message !== 'string' || !payload.message.trim()) {
    throw new WorkflowFailure('message must be a non-empty string', 'InvalidMessage');
  }
}

function appendMessage(run: DelegationRun, { message, ...payload }: AppendMessageInput): AppendMessageResult {
  const from = payload.from?.trim();
  const sentAt = payload.sentAt?.trim() || new Date(run.runtime.now()).toISOString();
  const totalMessages = run.appendMessage({ message, ...(from ? { from } : {}), sentAt });
  return { accepted: true, totalMessages };
}

function checkStop({ finalResult }: DelegationRun, payload?: StopDelegationInput): void {
  if (finalResult) throw new WorkflowFailure('delegation has already ended', 'DelegationEnded');
  const reason = payload?.reason;
  if (reason !== undefined && (typeof reason !== 'string' || !reason.trim())) {
    throw new WorkflowFailure('stop reason must be non-empty when provided', 'InvalidStopReason');
  }
}

function stop(run: DelegationRun, payload?: StopDelegationInput): StopDelegationResult {
  const reason = payload?.reason?.trim();
  const stoppedBy = payload?.stoppedBy?.trim();
  run.stopRequested = { ...(reason ? { reason } : {}), ...(stoppedBy ? { stoppedBy } : {}) };
  run.activeStep?.cancel();
  return { accepted: true };
}
