import { readInput, type CodeAgentInput } from '../../domain/contracts/input';
import type { CodeAgentResult } from '../../domain/shared/coderResult';
import { DEFAULT_MAX_REVISIONS, MAX_MEMORY_CANDIDATE_CHARS, type AgentResult } from '../../domain/shared/constants';
import { truncateHeadTail } from '../../domain/shared/truncate';
import { WorkflowFailure } from '../../domain/shared/workflowFailure';
import { isWorkspaceLostError } from '../../domain/workspace/types';
import { isSandboxUnavailableError, type SandboxHandle } from '../ports/sandboxProvider';
import type { WaitRuntime } from '../ports/workflowRuntime';
import { HumanWaits, registerWaitHandlers, type AfterWait } from './humanWaits';
import { CodeAgentRun, MAX_SANDBOX_RETRIES, type CodeAgentWorkflowDeps } from './runState';
import { humanAnswerSection, retrySpec, verifyArtifact } from './runText';
import { deliverResult, teardownCodeAgentRun } from './teardownAndDeliver';

/** Replay marker: old histories complete immediately instead of waiting. */
export const ASK_HUMAN_WAIT_PATCH = 'ask-human-wait';
/**
 * Replay marker for the user-ticket activity, the re-login wait, and token
 * refresh while waiting. Histories recorded before this marker skip all of it.
 */
export const TOKEN_EXCHANGE_PATCH = 'token-exchange-ticket';
/**
 * Replay marker for the write-approval wait. Histories recorded before this
 * marker do not read pending write calls and do not wait for them.
 */
export const WRITE_APPROVAL_PATCH = 'mcp-write-approval';
/**
 * Replay marker for the run repository list, the repository-access wait, and
 * passing the target repository into `issueRunKey`. Histories recorded before
 * this marker keep the previous command sequence.
 */
export const REPO_ACCESS_PATCH = 'repo-access';
/**
 * Replay marker for repository-memory extraction after a successful coder
 * push. Histories recorded before this marker skip the new activity.
 */
export const REPO_MEMORY_PATCH = 'repo-memory';
/**
 * Replay marker, read only for a run in the sandbox of a parent. A history without it
 * asked for the source of a sandbox that it did not create.
 */
export const PARENT_SANDBOX_PATCH = 'parent-sandbox-needs-no-source';

/** Replay marker. A history without it took the chain-end snapshot before it pushed. */
export const DELIVER_BEFORE_SNAPSHOT_PATCH = 'deliver-before-snapshot';

function defaultRuntime(): WaitRuntime {
  return {
    patched: () => true,
    upsertSearchAttributes: () => {},
    setHandler: () => {},
    condition: async () => false,
    sleep: async () => {},
    log: { info() {}, warn() {} },
  };
}

/**
 * The code agent workflow, parameterized by `SandboxProvider` and orchestrator
 * dependencies so workflow tests can run with a fake sandbox without touching
 * task queues or Pods.
 *
 * The order of activity calls, waits and `patched()` calls is part of the
 * replay contract: a change breaks runs that are already in flight.
 */
export async function runCodeAgent(args: unknown[], deps: CodeAgentWorkflowDeps): Promise<CodeAgentResult> {
  const info = deps.workflowInfo();
  let input: CodeAgentInput;
  try {
    input = readInput(args, info.workflowId);
  } catch (error) {
    throw new WorkflowFailure((error as Error).message, 'BadInput');
  }

  const runtime = deps.runtime ?? defaultRuntime();
  const sessions = registerWaitHandlers(runtime);
  const grant = await deps.orchestrator.verifyGrant({
    grant: input.delegation?.grant,
    workflowId: info.workflowId,
    runId: info.runId,
    requestedBy: input.delegation?.requestedBy,
    approvedBy: input.delegation?.approvedBy,
  });
  const run = new CodeAgentRun(input, deps, runtime, grant, info);
  const waits = new HumanWaits(run, sessions, grant.upsertSearchAttributes !== false);

  // One patched() call per run. Old histories have no marker and take neither branch.
  if (runtime.patched(TOKEN_EXCHANGE_PATCH) && input.delegation?.ticket) {
    await waits.acceptTicket(input.delegation.ticket, grant.verified);
  }
  const limitReached = await checkRevisionLimit(run, waits);
  if (limitReached) return limitReached;

  // One call each per run, after the paths that return before the sandbox. Old
  // histories have no marker, so they skip write approvals, repository access and memory.
  run.writeApprovalsOn = runtime.patched(WRITE_APPROVAL_PATCH);
  run.repoAccessOn = runtime.patched(REPO_ACCESS_PATCH);
  const repoMemoryOn = runtime.patched(REPO_MEMORY_PATCH);
  const deliverFirst = runtime.patched(DELIVER_BEFORE_SNAPSHOT_PATCH);
  if (run.repoAccessOn && input.repo) run.keys.repository = { repo: input.repo, branch: run.checkoutBranch };

  let ended: CodeAgentResult | undefined;
  let delivered: CodeAgentResult | undefined;
  try {
    ended = await runInSandbox(run, waits);
    // The chain-end snapshot must know what was pushed, so push first.
    if (!ended && deliverFirst) delivered = await deliverResult(run, repoMemoryOn);
  } finally {
    await deps.nonCancellable(() => teardownCodeAgentRun(run));
  }
  const { keys, workspace } = run;
  return {
    ...(ended ?? delivered ?? (await deliverResult(run, repoMemoryOn))),
    // Read after the teardown, which closes the run key and reads its usage.
    usedTokens: keys.usedTokens,
    ...keys.tokenDetail,
    ...(workspace.id ? { workspaceId: workspace.id } : {}),
    ...(workspace.sessionId ? { sessionId: workspace.sessionId } : {}),
    ...(workspace.delegated && workspace.pushedPatchSha256 ? { pushedPatchSha256: workspace.pushedPatchSha256 } : {}),
    ...(keys.toolCalls > 0 ? { toolCalls: keys.toolCalls } : {}),
  };
}

/** Asks a person before one more revision of a branch that already had the maximum. */
async function checkRevisionLimit(run: CodeAgentRun, waits: HumanWaits): Promise<CodeAgentResult | undefined> {
  const { coder, deps, input, runtime } = run;
  const { repo, baseBranch, targetBranch, maxRevisions = DEFAULT_MAX_REVISIONS } = input;
  if (!coder || !targetBranch) return undefined;
  const revisions = await deps.git.countAgentRevisions({ repo, baseBranch, targetBranch });
  if (revisions < maxRevisions) return undefined;
  const question = `Revision limit reached (${revisions}/${maxRevisions})`;
  if (!runtime.patched(ASK_HUMAN_WAIT_PATCH)) {
    return { summary: question, artifacts: [], usedTokens: 0, reason: 'revision_limit' };
  }
  const pending = { reason: 'revision_limit', question } as const;
  const wait = await waits.askHuman(pending);
  if (wait.status !== 'answered') return run.endedWhileWaiting(wait, pending);
  run.addToSpec(humanAnswerSection(wait.answer));
  return undefined;
}

/**
 * Runs the agent, moving to another sandbox when one is lost. Returns a result
 * only when the run ended in a wait or was stopped.
 */
async function runInSandbox(run: CodeAgentRun, waits: HumanWaits): Promise<CodeAgentResult | undefined> {
  const { coder, deps, input, keys, scratchOnly, workspace } = run;
  await keys.issue();
  if (input.workspace) run.handle = await workspace.bind(run.requestedBy, run.runId);
  const { snapshotBaseCommit } = workspace;
  // Only the sandbox of a parent has a handle here, and it needs no source.
  const needsNoSource = scratchOnly || (run.handle !== undefined && run.runtime.patched(PARENT_SANDBOX_PATCH));
  const { bundleUrl } = needsNoSource
    ? {}
    : await deps.orchestrator.sourceFor({
        repo: input.repo,
        branch: run.checkoutBranch,
        ...(snapshotBaseCommit ? { runId: run.runId, baseCommit: snapshotBaseCommit } : {}),
      });

  for (let attempt = 0; ; attempt++) {
    if (!run.resumedFromWait) run.startAttempt();
    try {
      const handle = run.handle ?? (await createSandbox(run, bundleUrl));
      return coder ? await runCoder(run, waits, handle) : await runResearcher(run, waits, handle);
    } catch (error) {
      if (isWorkspaceLostError(error)) {
        workspace.lost = true;
        const step = coder ? `${input.role} round ${Math.max(1, run.completedRounds)}` : input.role;
        throw new WorkflowFailure(
          `in-progress workspace worktree was lost during ${step}; previous chain-end snapshot preserved`,
          'workspace_lost',
        );
      }
      if (!isSandboxUnavailableError(error)) throw error;
      const { handle } = run;
      if (run.resumedFromWait && handle) {
        throw new WorkflowFailure('sandbox shard was lost while waiting for a human answer', 'SandboxLostDuringWait');
      }
      if (run.resumedFromWait || workspace.delegated || attempt >= MAX_SANDBOX_RETRIES) throw error;
      if (handle) {
        run.handle = undefined;
        await deps.sandboxProvider.kill(handle).catch(() => {});
      }
    }
  }
}

async function createSandbox(run: CodeAgentRun, bundleUrl: string | undefined): Promise<SandboxHandle> {
  const { checkoutBranch, input, keys, scratchOnly, taskId, workspace } = run;
  const { repo, baseBranch, workspaceKey } = input;
  const { id: workspaceId, snapshotUrl } = workspace;
  const runKey = keys.current!.key;
  const lease = workspace.activityLease(runKey);
  const handle = await run.deps.sandboxProvider.create({
    workspaceKey,
    ...(scratchOnly
      ? { scratch: true }
      : { repo, baseBranch, ...(checkoutBranch !== baseBranch ? { checkoutBranch } : {}) }),
    taskId,
    ...(workspaceId ? { workspaceId } : {}),
    ...(snapshotUrl ? { snapshotUrl, runKey } : {}),
    ...(bundleUrl ? { bundleUrl, runKey } : {}),
    ...(lease ? { workspaceLease: lease } : {}),
  });
  run.handle = handle;
  workspace.sessionId ||= handle.opencodeSessionId;
  const { path: worktreePath, sandboxQueue } = handle;
  await workspace.heartbeat({ ...(sandboxQueue ? { sandboxQueue } : {}), worktreePath });
  return handle;
}

async function runAgentRound(run: CodeAgentRun, handle: SandboxHandle, spec: string): Promise<AgentResult> {
  const { input, keys, workspace } = run;
  const { baseUrl, key: runKey, mcpUrl } = keys.current!;
  const { sessionId } = workspace;
  const lease = workspace.activityLease(runKey);
  const result = await run.deps.sandboxProvider.exec(handle, {
    workspaceKey: input.workspaceKey,
    role: input.role,
    spec,
    llmBaseUrl: baseUrl,
    runKey,
    ...(mcpUrl ? { mcpUrl } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(workspace.delegated ? { expectExistingWorktree: true } : {}),
    // A revision keeps the description of its PR/MR, so no template goes to the sandbox.
    ...(input.targetBranch
      ? { skipPrBody: true }
      : {
          ...(input.prTemplate ? { prTemplate: input.prTemplate } : {}),
          ...(input.prTemplatePath ? { prTemplatePath: input.prTemplatePath } : {}),
        }),
    ...(lease ? { workspaceLease: lease } : {}),
    maxSeconds: 40 * 60,
  });
  run.result = result;
  if (result.sessionId) workspace.sessionId = result.sessionId;
  await workspace.heartbeat();
  return result;
}

async function runResearcher(
  run: CodeAgentRun,
  waits: HumanWaits,
  handle: SandboxHandle,
): Promise<CodeAgentResult | undefined> {
  while (true) {
    const before = await waits.signInAgain();
    if (isEnded(before)) return before.ended;
    await runAgentRound(run, handle, run.spec);
    const stopped = waits.stopped();
    if (stopped) return stopped;
    const signIn = await waits.signInAgain();
    if (isEnded(signIn)) return signIn.ended;
    const approvals = await waits.settleApprovals();
    if (isEnded(approvals)) return approvals.ended;
    if (signIn === 'continue' && approvals === 'continue') return undefined;
  }
}

/** Repeats verify rounds until the work is done. New instructions from a person start again at round 1. */
async function runCoder(
  run: CodeAgentRun,
  waits: HumanWaits,
  handle: SandboxHandle,
): Promise<CodeAgentResult | undefined> {
  const { maxAttempts } = run;
  let round = 1;
  while (true) {
    const next = round <= maxAttempts ? await runCoderRound(run, waits, handle, round) : await askAfterLastRound(run, waits);
    if (isEnded(next)) return next.ended;
    if (next === 'continue') return undefined;
    round = next === 'again' ? 1 : round + 1;
  }
}

/** One agent run and its verification. `retry` means verification failed and the next round may fix it. */
async function runCoderRound(
  run: CodeAgentRun,
  waits: HumanWaits,
  handle: SandboxHandle,
  round: number,
): Promise<AfterWait | 'retry'> {
  const { maxAttempts } = run;
  const stoppedBefore = waits.stopped();
  if (stoppedBefore) return { ended: stoppedBefore };
  const before = await waits.signInAgain();
  if (isEnded(before)) return before;
  run.completedRounds = round;
  const spec = round > 1 && run.lastVerify ? retrySpec(run.spec, round, maxAttempts, run.lastVerify) : run.spec;
  const result = await runAgentRound(run, handle, spec);
  run.artifacts.push(...result.artifacts);
  run.prTitle = result.prTitle ?? run.prTitle;
  run.prBody = result.prBody ?? run.prBody;
  run.prTemplate = result.prTemplate ?? run.prTemplate;
  if (result.memoryCandidates) {
    const candidates = [run.memoryCandidates, result.memoryCandidates].filter(Boolean).join('\n\n');
    run.memoryCandidates = truncateHeadTail(candidates, MAX_MEMORY_CANDIDATE_CHARS);
  }
  if (result.patchRef) await verifyRound(run, handle, round);

  const stoppedAfter = waits.stopped();
  if (stoppedAfter) return { ended: stoppedAfter };
  const signIn = await waits.signInAgain();
  if (isEnded(signIn)) return signIn;
  const approvals = await waits.settleApprovals();
  if (isEnded(approvals)) return approvals;
  // A renewed sign-in starts another round now. Otherwise a question in
  // this round is handled next, and a write approval runs a round after that.
  if (signIn === 'again') return 'again';
  if (result.question && run.runtime.patched(ASK_HUMAN_WAIT_PATCH)) {
    const { lastVerify } = run;
    return waits.askAndResume({
      reason: 'agent_question',
      question: result.question,
      ...(lastVerify ? { lastVerify } : {}),
    });
  }
  if (approvals === 'again') return 'again';
  return result.patchRef && !run.verifyPassed ? 'retry' : 'continue';
}

async function verifyRound(run: CodeAgentRun, handle: SandboxHandle, round: number): Promise<void> {
  const { workspaceKey, verifyCommands, verifyCwd } = run.input;
  const lease = run.workspace.activityLease(run.keys.current?.key);
  const verified = await run.deps.sandboxProvider.verify(handle, {
    workspaceKey,
    ...(verifyCommands ? { commands: verifyCommands } : {}),
    ...(verifyCwd ? { cwd: verifyCwd } : {}),
    ...(lease ? { workspaceLease: lease } : {}),
  });
  run.artifacts.push(verifyArtifact(round, run.maxAttempts, verified));
  run.lastVerify = verified;
  if (verified.passed) run.verifyPassed = true;
}

/** Every round failed verification. Old histories end here without asking. */
async function askAfterLastRound(run: CodeAgentRun, waits: HumanWaits): Promise<AfterWait> {
  const stopped = waits.stopped();
  if (stopped) return { ended: stopped };
  if (!run.runtime.patched(ASK_HUMAN_WAIT_PATCH)) return 'continue';
  const { completedRounds, lastVerify, maxAttempts } = run;
  return waits.askAndResume({
    reason: 'verify_failed',
    question: `Verification failed (${completedRounds}/${maxAttempts} rounds tried)`,
    ...(lastVerify ? { lastVerify } : {}),
  });
}

function isEnded(next: AfterWait | 'retry'): next is { ended: CodeAgentResult } {
  return typeof next === 'object';
}
