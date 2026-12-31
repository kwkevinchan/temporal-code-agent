import type { DelegationAgentStep, DelegationStep, DelegationStepOutcome, DelegationWorkflowStep } from '../../domain/delegation/types';
import { changeTitle, verificationText } from '../../domain/shared/changeText';
import type { AgentResult, VerifyResult } from '../../domain/shared/constants';
import { messageOf } from '../../domain/shared/errorMessage';
import { isRecord } from '../../domain/shared/record';
import { readTokenDetail, type TokenDetail } from '../../domain/shared/tokenDetail';
import { truncateHeadTail } from '../../domain/shared/truncate';
import type { CancelScope } from '../ports/workflowRuntime';
import type { Source } from './chainWorkspace';
import { renewDuringWait, RUN_KEY_TTL_SECONDS, stepOutcome, type DelegationRun } from './delegationRun';
import { agentStepSpec } from './stepSpec';

const AGENT_STEP_MAX_SECONDS = 1800;

/** Ends a child that never finishes. The sandbox deletes a worktree that was idle for 24 hours. */
const WORKFLOW_STEP_MAX_MS = 23 * 60 * 60_000;

/** Child results that return normally although the child did not do its work. */
const UNFINISHED_REASONS = ['human_answer_timeout', 'stopped', 'revision_limit'];

/** Replay marker. A step that was already billed without it keeps the order of `billAgentStep`. */
export const BILL_ONCE_PATCH = 'delegation-bill-once';

/** Replay marker, read only for a step with `publishPr`. A step that ran without it pushed nothing. */
export const PUBLISH_PR_PATCH = 'delegation-agent-publish-pr';

/** Replay marker, read only for a child with a repository and no sandbox. A history without it gave the child an empty one. */
export const CHILD_REPOSITORY_PATCH = 'delegation-child-repository-sandbox';

const MAX_SUMMARY_CHARS = 2000;

type AgentStepResult = AgentResult & { changeUrl?: string; branchUrl?: string; compareUrl?: string };

export type StepAttempt = { outcome: DelegationStepOutcome } | { error: unknown; timedOut: boolean; durationMs: number };

/** Runs one step, and cancels it when its time is used up. */
export async function runStep(run: DelegationRun, step: DelegationStep, index: number): Promise<StepAttempt> {
  const { runtime, usage } = run;
  const startedAt = runtime.now();
  const elapsedMs = () => Math.max(0, runtime.now() - startedAt);
  let timedOut = false;
  const stepScope = runtime.createScope();
  const timerScope = runtime.createScope();
  run.activeStep = stepScope;
  const ownTimeLimit = run.limitsCoverAgentStepsOnly && step.kind === 'workflow';
  const timer = timerScope.run(async () => {
    await runtime.sleep(ownTimeLimit ? WORKFLOW_STEP_MAX_MS : usage.remainingExecutionMs);
    timedOut = true;
    stepScope.cancel();
  });
  // A workflow cancellation rejects the timer while the step still cleans up. Without a handler
  // at that moment, Temporal fails the workflow task again and again.
  timer.catch(() => {});

  let attempt: { outcome: DelegationStepOutcome } | { error: unknown };
  try {
    const outcome = await stepScope.run(async () => {
      const done = await (step.kind === 'agent'
        ? runAgentStep(run, step, index, stepScope)
        : runWorkflowStep(run, step, index));
      return stepOutcome(step, { status: 'completed', ...done, durationMs: elapsedMs() });
    });
    attempt = { outcome };
  } catch (error) {
    attempt = { error };
  }
  timerScope.cancel();
  await timer.catch(() => {});
  usage.add(step.kind, { executionMs: elapsedMs() });
  run.activeStep = undefined;
  return 'outcome' in attempt ? attempt : { ...attempt, timedOut, durationMs: elapsedMs() };
}

type StepOutput = Pick<DelegationStepOutcome, 'output' | 'summary' | 'usedTokens' | 'toolCalls'> & TokenDetail;

/** The key of a sandbox that may work on a repository, with the budget that the run has left. */
function sandboxKeyArgs({ plan, runId, usage, workflowId, verified }: DelegationRun, repo?: string, branch?: string) {
  return {
    runId,
    ttlSeconds: RUN_KEY_TTL_SECONDS,
    maxTokens: usage.remainingTokens,
    maxToolCalls: usage.agentRunToolCallLimit,
    delegationWorkflowId: workflowId,
    delegationAllowedTargets: plan.confirmedTargets,
    mcp: { verified, requestedBy: plan.owner },
    ...(repo ? { repo } : {}),
    ...(branch ? { branch } : {}),
  };
}

async function runAgentStep(
  run: DelegationRun,
  step: DelegationAgentStep,
  index: number,
  stepScope: CancelScope,
): Promise<StepOutput> {
  const runKey = await run.deps.orchestrator.issueRunKey(sandboxKeyArgs(run, step.repo, step.baseBranch));
  let result: AgentStepResult;
  try {
    const { agentResult, verified } = await runAgentAndVerify(run, step, index, runKey);
    result = agentResult;
    if (step.publishPr && run.runtime.patched(PUBLISH_PR_PATCH)) {
      result = await publishChanges(run, step, agentResult, verified);
    }
    if (!run.runtime.patched(BILL_ONCE_PATCH)) {
      return { summary: result.summary, output: result, ...(await billAgentStep(run)) };
    }
  } catch (error) {
    await billAgentStep(run, { afterFailure: true });
    throw error;
  }
  return { summary: result.summary, output: result, ...(await billAgentStepOnce(run, stepScope)) };
}

async function runAgentAndVerify(
  run: DelegationRun,
  step: DelegationAgentStep,
  index: number,
  { baseUrl, key: runKey, mcpUrl }: { baseUrl: string; key: string; mcpUrl?: string },
): Promise<{ agentResult: AgentResult; verified?: VerifyResult }> {
  const { plan, workspace } = run;
  const { workspaceKey } = plan;
  const { sandboxProvider } = run.deps;
  const handle = await workspace.sandboxForAgent(runKey, step);
  const hasRepository = run.steps.some(s => s.kind === 'agent' && s.repo !== undefined);
  const spec = agentStepSpec(plan.brief, step, index, run.takeNewMessages(), { hasRepository });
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
  if (!commands || commands.length === 0) return { agentResult: result };
  const verified = await sandboxProvider.verify(handle, {
    workspaceKey,
    commands,
    ...(cwd ? { cwd } : {}),
    ...workspace.leaseInput(runKey),
  });
  if (!verified.passed) {
    throw new Error(`verify failed: ${verified.errorOutput ?? verified.failedCommand ?? 'unknown'}`);
  }
  return { agentResult: result, verified };
}

/**
 * Commits and pushes the patch of the step from the orchestrator and opens a pull or
 * merge request, so that the sandbox never needs a Git credential.
 */
async function publishChanges(
  { deps, plan, runId, workflowId, workspace }: DelegationRun,
  step: DelegationAgentStep,
  result: AgentResult,
  verified: VerifyResult | undefined,
): Promise<AgentStepResult> {
  const { patchRef, summary, prTitle, prBody, prTemplate } = result;
  if (!patchRef || patchRef.bytes === 0) {
    return { ...result, summary: withNote(summary, 'No files changed, so no pull or merge request was opened.') };
  }
  if (!deps.git) throw new Error('publishPr needs the pushAndOpenPR activity');
  // The Temporal run id keeps a later run of the same plan off the branch of an earlier one.
  const runSuffix = runId.slice(runId.lastIndexOf('/') + 1).slice(0, 8);
  // One path component, so that no step id can make a ref name that Git refuses.
  const slug = `${plan.workspaceKey}-${step.id}-${runSuffix}`.replace(/[^A-Za-z0-9._-]+|\.{2,}/g, '-').replace(/^\.+/, '');
  const branch = `code-agent/${slug}`;
  const body = prBody ?? prTemplate;
  const pushed = await deps.git.pushAndOpenPR({
    repo: step.repo!,
    baseBranch: step.baseBranch!,
    branch,
    patchRef,
    title: changeTitle(step.prTitle, prTitle, step.title),
    ...(body ? { body } : {}),
    summary,
    verification: verificationText(verified),
    workflowId,
  });
  workspace.pushedPatchSha256 = patchRef.sha256;
  const { changeUrl, branchUrl, compareUrl } = pushed;
  const links = [
    `Branch: ${branchUrl}`,
    changeUrl ? `PR/MR: ${changeUrl}` : `No PR/MR opened. Open one here: ${compareUrl}`,
  ].join('\n');
  return {
    ...result,
    summary: withNote(summary, links),
    artifacts: [
      ...(changeUrl ? [{ name: 'change', description: changeUrl }] : []),
      { name: 'branch', description: branchUrl },
      { name: 'compare', description: compareUrl },
      ...result.artifacts,
    ],
    ...(changeUrl ? { changeUrl } : {}),
    branchUrl,
    compareUrl,
  };
}

/** Appends a note. The summary of the agent gives up space, so that the links stay whole. */
function withNote(summary: string, note: string): string {
  const budget = Math.max(0, MAX_SUMMARY_CHARS - note.length - 2);
  return `${truncateHeadTail(summary, budget)}\n\n${note}`;
}

/**
 * Revokes the run key and adds what the step used. After a failure this also
 * runs when the step was cancelled, and counters that cannot be read add nothing.
 */
async function billAgentStep(
  { deps, runId, runtime, usage }: DelegationRun,
  { afterFailure = false } = {},
): Promise<{ usedTokens: number; toolCalls: number } & TokenDetail> {
  const { orchestrator } = deps;
  const read = <T>(call: () => Promise<T>, fallback: T) =>
    afterFailure ? runtime.nonCancellable(() => call().catch(() => fallback)) : call();
  const revoked = await read<{ usedTokens: number }>(() => orchestrator.revokeRunKey({ runId }), usage.lastAgentRun);
  const usedTokens = usage.addAgentRunTokens(revoked.usedTokens);
  const detail = usage.addAgentRunDetail(readTokenDetail(revoked));
  const counted = await read<{ calls: number }>(() => orchestrator.runToolCallCount({ runId }), usage.lastAgentRun);
  const toolCalls = usage.addAgentRunToolCalls(counted.calls);
  return { usedTokens, toolCalls, ...detail };
}

/**
 * Bills a step whose agent and checks succeeded. A stop or a timeout does not
 * interrupt the billing, so each activity succeeds only once. The step still
 * fails afterwards with the first thing that went wrong: the cancellation, or
 * an activity that used up its retries. That activity gets one more try.
 */
async function billAgentStepOnce(
  { deps, runId, runtime, usage }: DelegationRun,
  stepScope: CancelScope,
): Promise<{ usedTokens: number; toolCalls: number } & TokenDetail> {
  const { orchestrator } = deps;
  let failure: { error: unknown } | undefined;
  const read = async <T>(call: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      if (failure) return fallback;
      failure = { error: stepScope.cancelledBy ?? error };
      return call().catch(() => fallback);
    }
  };
  const used = await runtime.nonCancellable(async () => {
    const revoked = await read<{ usedTokens: number }>(() => orchestrator.revokeRunKey({ runId }), usage.lastAgentRun);
    const usedTokens = usage.addAgentRunTokens(revoked.usedTokens);
    const detail = usage.addAgentRunDetail(readTokenDetail(revoked));
    const counted = await read<{ calls: number }>(() => orchestrator.runToolCallCount({ runId }), usage.lastAgentRun);
    return { usedTokens, toolCalls: usage.addAgentRunToolCalls(counted.calls), ...detail };
  });
  if (failure) throw failure.error;
  if (stepScope.cancelledBy) throw stepScope.cancelledBy;
  return used;
}

async function runWorkflowStep(run: DelegationRun, step: DelegationWorkflowStep, index: number): Promise<StepOutput> {
  const { target } = step;
  const workflowId = `${run.workflowId}/step-${index + 1}-${step.id}`;
  const input = { ...step.input };
  if (target.passWorkspaceLease && run.workspace.held) {
    const source = childRepository(run, input);
    await run.workspace.prepareSandboxForChild(
      source && { source, key: sandboxKeyArgs(run, source.repo, source.checkoutBranch ?? source.baseBranch) },
    );
    input.workspace = sharedWorkspaceInput(run, input);
  }
  if ((run.input.delegation || run.verified) && input.delegation === undefined) {
    input.delegation = await childDelegation(run, workflowId);
  }
  const invoke = () => run.deps.invokeTarget(target, input, { workflowId });
  const output = await (run.limitsCoverAgentStepsOnly ? keepAliveDuring(run, invoke) : invoke());
  const { summary, usedTokens, toolCalls } = readChildUsage(output);
  run.usage.add('workflow', { tokens: usedTokens, toolCalls });
  const detail = readTokenDetail(output);
  run.usage.addChildDetail(detail);
  const reason = isRecord(output) ? output.reason : undefined;
  if (run.limitsCoverAgentStepsOnly && typeof reason === 'string' && UNFINISHED_REASONS.includes(reason)) {
    throw new Error(`child workflow ended with ${reason}${summary ? `: ${summary}` : ''}`);
  }
  return { ...(summary ? { summary } : {}), output, usedTokens, toolCalls, ...detail };
}

/**
 * The repository that the shared sandbox needs for a child, when no sandbox exists yet. The child
 * does not clone into a sandbox that it is handed, so an empty one would leave it without its repository.
 */
function childRepository(
  { workspace, runtime }: DelegationRun,
  { repo, baseBranch, targetBranch, role }: Record<string, unknown>,
): Source | undefined {
  if (workspace.handle || typeof repo !== 'string' || !repo || typeof baseBranch !== 'string' || !baseBranch) {
    return undefined;
  }
  if (!runtime.patched(CHILD_REPOSITORY_PATCH)) return undefined;
  // Like `codeAgentWorkflow`: a coder with `targetBranch` revises that branch.
  const revises = role !== 'researcher' && typeof targetBranch === 'string' && targetBranch !== '';
  return { repo, baseBranch, ...(revises && targetBranch !== baseBranch ? { checkoutBranch: targetBranch } : {}) };
}

/** Renews the workspace lease and the run row while a child runs, then restores the normal lease TTL. */
async function keepAliveDuring<T>(run: DelegationRun, work: () => Promise<T>): Promise<T> {
  const { delegationId, runtime, workspace } = run;
  const { leaseTtlMs, renewMs } = workspace.waitLease(WORKFLOW_STEP_MAX_MS);
  const endsAt = runtime.now() + WORKFLOW_STEP_MAX_MS;
  const renew = () =>
    renewDuringWait(run, 'a workflow step', { leaseTtlMs, remainingMs: Math.max(0, endsAt - runtime.now()) });
  await renew();
  const renewalScope = runtime.createScope();
  const renewals = renewalScope.run(async () => {
    while (true) {
      await runtime.sleep(renewMs);
      await renew();
    }
  });
  // Handled at once, because a cancellation can end the renewals before the child.
  const ended = renewals.catch(() => {});
  try {
    return await work();
  } finally {
    renewalScope.cancel();
    await ended;
    // The child may have finished its work, so a failed renewal must not fail the step.
    await workspace.heartbeat().catch(error =>
      runtime.log.warn('workspace lease renewal after a workflow step failed', {
        delegationId,
        workspaceId: workspace.id,
        error: messageOf(error),
      }),
    );
  }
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
