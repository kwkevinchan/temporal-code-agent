import type { DelegationAgentStep, DelegationStep, DelegationStepOutcome, DelegationWorkflowStep } from '../../domain/delegation/types';
import { isRecord } from '../../domain/shared/record';
import { RUN_KEY_TTL_SECONDS, stepOutcome, type DelegationRun } from './delegationRun';
import { agentStepSpec } from './stepSpec';

const AGENT_STEP_MAX_SECONDS = 1800;

export type StepAttempt = { outcome: DelegationStepOutcome } | { error: unknown; timedOut: boolean; durationMs: number };

/** Runs one step, and cancels it when the execution time of the chain is used up. */
export async function runStep(run: DelegationRun, step: DelegationStep, index: number): Promise<StepAttempt> {
  const { runtime, usage } = run;
  const startedAt = runtime.now();
  const elapsedMs = () => Math.max(0, runtime.now() - startedAt);
  let timedOut = false;
  const stepScope = runtime.createScope();
  const timerScope = runtime.createScope();
  run.activeStep = stepScope;
  const timer = timerScope.run(async () => {
    await runtime.sleep(usage.remainingExecutionMs);
    timedOut = true;
    stepScope.cancel();
  });
  // A workflow cancellation rejects the timer while the step still cleans up. Without a handler
  // at that moment, Temporal fails the workflow task again and again.
  timer.catch(() => {});

  let attempt: { outcome: DelegationStepOutcome } | { error: unknown };
  try {
    const outcome = await stepScope.run(async () => {
      const done = await (step.kind === 'agent' ? runAgentStep(run, step, index) : runWorkflowStep(run, step, index));
      return stepOutcome(step, { status: 'completed', ...done, durationMs: elapsedMs() });
    });
    attempt = { outcome };
  } catch (error) {
    attempt = { error };
  }
  timerScope.cancel();
  await timer.catch(() => {});
  usage.executionMs += elapsedMs();
  run.activeStep = undefined;
  return 'outcome' in attempt ? attempt : { ...attempt, timedOut, durationMs: elapsedMs() };
}

type StepOutput = Pick<DelegationStepOutcome, 'output' | 'summary' | 'usedTokens' | 'toolCalls'>;

async function runAgentStep(run: DelegationRun, step: DelegationAgentStep, index: number): Promise<StepOutput> {
  const { plan, runId, usage } = run;
  const { repo, baseBranch } = step;
  const runKey = await run.deps.orchestrator.issueRunKey({
    runId,
    ttlSeconds: RUN_KEY_TTL_SECONDS,
    maxTokens: usage.remainingTokens,
    maxToolCalls: usage.agentRunToolCallLimit,
    delegationWorkflowId: run.workflowId,
    delegationAllowedTargets: plan.confirmedTargets,
    mcp: { verified: run.verified, requestedBy: plan.owner },
    ...(repo ? { repo } : {}),
    ...(baseBranch ? { branch: baseBranch } : {}),
  });
  try {
    const result = await runAgentAndVerify(run, step, index, runKey);
    return { summary: result.summary, output: result, ...(await billAgentStep(run)) };
  } catch (error) {
    await billAgentStep(run, { afterFailure: true });
    throw error;
  }
}

async function runAgentAndVerify(
  run: DelegationRun,
  step: DelegationAgentStep,
  index: number,
  { baseUrl, key: runKey, mcpUrl }: { baseUrl: string; key: string; mcpUrl?: string },
) {
  const { plan, workspace } = run;
  const { workspaceKey } = plan;
  const { sandboxProvider } = run.deps;
  const handle = await workspace.sandboxForAgent(runKey, step);
  const spec = agentStepSpec(plan.brief, step, index, run.takeNewMessages());
  const { sessionId } = workspace;
  const result = await sandboxProvider.exec(handle, {
    workspaceKey,
    role: step.role ?? 'coder',
    spec,
    llmBaseUrl: baseUrl,
    runKey,
    ...(mcpUrl ? { mcpUrl } : {}),
    ...(sessionId ? { sessionId } : {}),
    expectExistingWorktree: true,
    ...workspace.leaseInput(runKey),
    maxSeconds: Math.max(1, Math.min(AGENT_STEP_MAX_SECONDS, Math.ceil(run.usage.remainingExecutionMs / 1000))),
  });
  if (result.sessionId) workspace.sessionId = result.sessionId;

  const { verifyCommands: commands, verifyCwd: cwd } = step;
  if (commands && commands.length > 0) {
    const verified = await sandboxProvider.verify(handle, {
      workspaceKey,
      commands,
      ...(cwd ? { cwd } : {}),
      ...workspace.leaseInput(runKey),
    });
    if (!verified.passed) {
      throw new Error(`verify failed: ${verified.errorOutput ?? verified.failedCommand ?? 'unknown'}`);
    }
  }
  return result;
}

/**
 * Revokes the run key and adds what the step used. After a failure this also
 * runs when the step was cancelled, and counters that cannot be read add nothing.
 */
async function billAgentStep(
  { deps, runId, runtime, usage }: DelegationRun,
  { afterFailure = false } = {},
): Promise<{ usedTokens: number; toolCalls: number }> {
  const { orchestrator } = deps;
  const read = <T>(call: () => Promise<T>, fallback: T) =>
    afterFailure ? runtime.nonCancellable(() => call().catch(() => fallback)) : call();
  const revoked = await read<{ usedTokens: number }>(() => orchestrator.revokeRunKey({ runId }), usage.lastAgentRun);
  const usedTokens = usage.addAgentRunTokens(revoked.usedTokens);
  const counted = await read<{ calls: number }>(() => orchestrator.runToolCallCount({ runId }), usage.lastAgentRun);
  const toolCalls = usage.addAgentRunToolCalls(counted.calls);
  return { usedTokens, toolCalls };
}

async function runWorkflowStep(run: DelegationRun, step: DelegationWorkflowStep, index: number): Promise<StepOutput> {
  const { target } = step;
  const workflowId = `${run.workflowId}/step-${index + 1}-${step.id}`;
  const input = { ...step.input };
  if (target.passWorkspaceLease && run.workspace.held) {
    await run.workspace.prepareSandboxForChild();
    input.workspace = sharedWorkspaceInput(run, input);
  }
  if ((run.input.delegation || run.verified) && input.delegation === undefined) {
    input.delegation = await childDelegation(run, workflowId);
  }
  const output = await run.deps.invokeTarget(target, input, { workflowId });
  const { summary, usedTokens, toolCalls } = readChildUsage(output);
  run.usage.tokens += usedTokens;
  run.usage.toolCalls += toolCalls;
  return { ...(summary ? { summary } : {}), output, usedTokens, toolCalls };
}

/** Lets the child work in the sandbox of the chain, under the lease of the chain. */
function sharedWorkspaceInput({ workspace }: DelegationRun, input: Record<string, unknown>): Record<string, unknown> {
  const { handle, held, sessionId } = workspace;
  const given = isRecord(input.workspace) ? input.workspace : {};
  const isScratch = !input.repo && !input.baseBranch && given.scratch === undefined;
  return {
    ...given,
    workspaceId: held?.workspaceId,
    leaseId: held?.leaseId,
    ...(isScratch ? { scratch: true } : {}),
    ...(handle ? { existingHandle: handle } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

/** A grant and ticket bound to the child. The parent's own are single-use and are never forwarded. */
async function childDelegation(run: DelegationRun, childWorkflowId: string): Promise<Record<string, unknown>> {
  const { owner } = run.plan;
  const approvedBy = run.input.delegation?.approvedBy;
  const prepared = await run.deps.orchestrator.prepareChildDelegation?.({
    parentRunId: run.runId,
    childWorkflowId,
    owner,
    approvedBy,
    verified: run.verified,
  });
  return {
    requestedBy: owner,
    ...(approvedBy ? { approvedBy } : {}),
    ...(prepared?.grant ? { grant: prepared.grant } : {}),
    ...(prepared?.ticket ? { ticket: prepared.ticket } : {}),
  };
}

function readChildUsage(output: unknown): { usedTokens: number; toolCalls: number; summary?: string } {
  const { usedTokens, toolCalls, summary } = isRecord(output) ? output : {};
  return {
    usedTokens: readCount(usedTokens),
    toolCalls: readCount(toolCalls),
    ...(typeof summary === 'string' && summary.trim() ? { summary: summary.trim() } : {}),
  };
}

function readCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
