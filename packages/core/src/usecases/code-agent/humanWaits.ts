import type { CodeAgentResult } from '../../domain/shared/coderResult';
import { DEFAULT_WAIT_TICK_MS } from '../../domain/shared/constants';
import { parseApprovalReply } from '../../domain/security/approvalDecision';
import type { WaitRuntime } from '../ports/workflowRuntime';
import type { CodeAgentRun } from './runState';
import {
  approvalQuestion,
  humanAnswerSection,
  RENEWED_SECTION,
  repoDecisionSection,
  reposAddedSection,
  writeDecisionSection,
  type ApprovalDecision,
} from './runText';
import {
  askHumanKind,
  createAskHumanSession,
  createReauthSession,
  reauthKind,
  registerAskHumanHandlers,
  registerReauthHandlers,
  waitWithKind,
  type AskHumanSession,
  type HumanAnswer,
  type PendingQuestion,
  type ReauthSession,
  type SharedWaitOutcome,
  type WaitTick,
} from './waitLoop';

const APPROVAL_TIMEOUT_REASON = 'timed out waiting for approval';

/** How the run goes on after a wait: it ends, runs another round, or carries on. */
export type AfterWait = { ended: CodeAgentResult } | 'again' | 'continue';

export type WaitSessions = { question: AskHumanSession; reauth: ReauthSession };

/**
 * Registered for the whole run so a reauth update is not dropped between waits.
 * The handler refuses it until the re-login session is armed or waiting.
 */
export function registerWaitHandlers(runtime: WaitRuntime): WaitSessions {
  const question = createAskHumanSession();
  registerAskHumanHandlers(runtime, question);
  const reauth = createReauthSession(question.stop);
  registerReauthHandlers(runtime, reauth);
  return { question, reauth };
}

/** The places where a run stops and waits for a person. The sandbox handle is kept in all of them. */
export class HumanWaits {
  private ticketAccepted = false;
  private refreshIntervalMs?: number;
  /** Links for the existing branch being revised, looked up once on the first wait. */
  private knownLinks?: { branchUrl?: string; changeUrl?: string };

  constructor(
    private readonly run: CodeAgentRun,
    private readonly sessions: WaitSessions,
    private readonly upsert: boolean,
  ) {}

  /** The result of the run when a person asked it to stop while it was working. */
  stopped(): CodeAgentResult | undefined {
    const { requested, reason, stoppedBy } = this.sessions.question.stop;
    return requested ? this.run.endedWhileWaiting({ status: 'stopped', reason, stoppedBy }, { question: '' }) : undefined;
  }

  /** The activity sees only ciphertext. With the switch off it does not decrypt. */
  async acceptTicket(ticket: string, verified: boolean): Promise<void> {
    const { runId, workflowId, requestedBy, maxTokens, ttlSeconds, waitTimeoutSeconds } = this.run;
    const accepted = await this.run.deps.orchestrator.acceptTicket({
      runId,
      workflowId,
      verified,
      requestedBy,
      ticket,
      maxTokens,
      ttlSeconds: Math.max(ttlSeconds, waitTimeoutSeconds),
    });
    this.ticketAccepted = accepted.accepted === true;
    this.refreshIntervalMs = accepted.refreshIntervalMs;
  }

  async askHuman(question: PendingQuestion): Promise<SharedWaitOutcome<HumanAnswer>> {
    const { run } = this;
    const session = this.sessions.question;
    const { branchUrl, changeUrl } = await this.branchLinks();
    session.pending = { ...question, ...(branchUrl ? { branchUrl } : {}), ...(changeUrl ? { changeUrl } : {}) };
    session.answer = undefined;
    // Accept answers from here on: a humanAnswer that arrives while the key is
    // being revoked must not be dropped as "not waiting".
    session.waiting = true;
    await run.keys.pause(question.reason);
    await run.workspace.heartbeatForWait();
    const wait = await waitWithKind(run.runtime, {
      kind: askHumanKind(run.input.approvers),
      upsert: this.upsert,
      state: session,
      timeoutMs: run.waitTimeoutMs,
      ...this.tick(),
    });
    // Restore the normal short lease TTL now that active execution is resuming.
    if (wait.status === 'answered') await run.workspace.heartbeat();
    return wait;
  }

  /** Asks a question the run cannot go on without. The answer becomes part of the spec. */
  async askAndResume(question: PendingQuestion): Promise<AfterWait> {
    const wait = await this.askHuman(question);
    if (wait.status !== 'answered') return { ended: this.run.endedWhileWaiting(wait, question) };
    this.run.addToSpec(humanAnswerSection(wait.answer));
    await this.resume();
    return 'again';
  }

  private async resume(): Promise<void> {
    await this.run.keys.issue();
    this.run.resumedFromWait = true;
    this.run.restartVerification();
  }

  private async branchLinks(): Promise<{ branchUrl?: string; changeUrl?: string }> {
    const { coder, deps, input } = this.run;
    if (!coder || !input.targetBranch || !deps.git.branchLinks) return {};
    this.knownLinks ??= await deps.git
      .branchLinks({ repo: input.repo, baseBranch: input.baseBranch, branch: input.targetBranch })
      .catch(() => ({}));
    return this.knownLinks;
  }

  /**
   * Wait for a new ticket when this user or model run has been marked as needing
   * a sign-in. Automatic runs never wait here: they have no accepted ticket.
   * Without a new ticket in time the run goes on without user authorization.
   */
  async signInAgain(): Promise<AfterWait> {
    if (!this.ticketAccepted) return 'continue';
    const { run } = this;
    const { runId } = run;
    const session = this.sessions.reauth;
    const status = await run.deps.orchestrator.reauthStatus({ runId });
    if (!status.pending || status.trigger === 'automatic') return 'continue';
    session.pending = status.pending;
    session.answer = undefined;
    session.armed = true;
    const paused = await run.keys.pause('reauth');
    if (run.handle) run.resumedFromWait = true;
    const wait = await this.waitForTicket();
    if (wait !== 'stopped') {
      if (paused) await run.keys.issue();
      await run.workspace.heartbeat();
    }
    session.armed = false;
    session.answer = undefined;
    if (wait === 'stopped') return { ended: this.stopped()! };
    if (wait === 'timeout') return 'continue';
    run.restartVerification();
    return 'again';
  }

  /** Waits until a ticket is accepted. A refused ticket starts the wait again. */
  private async waitForTicket(): Promise<'renewed' | 'stopped' | 'timeout'> {
    const { run } = this;
    const { runId, workflowId, requestedBy } = run;
    const { orchestrator } = run.deps;
    const session = this.sessions.reauth;
    while (true) {
      await run.workspace.heartbeatForWait();
      const wait = await waitWithKind(run.runtime, {
        kind: reauthKind(),
        upsert: this.upsert,
        state: session,
        timeoutMs: run.waitTimeoutMs,
        ...this.tick(),
      });
      if (wait.status === 'stopped') return 'stopped';
      if (wait.status === 'timeout') {
        await orchestrator.clearReauth({ runId });
        this.ticketAccepted = false;
        return 'timeout';
      }
      // Clear before the activity so a newer update during validation is kept.
      session.answer = undefined;
      const { ticket } = wait.answer;
      const { accepted } = await orchestrator.acceptReauthTicket({ runId, workflowId, requestedBy, ticket });
      if (accepted) {
        run.addToSpec(RENEWED_SECTION);
        return 'renewed';
      }
      const again = await orchestrator.reauthStatus({ runId });
      if (again.pending) session.pending = again.pending;
    }
  }

  /**
   * After a round, wait when this run has pending write calls or repository
   * requests. Re-login runs first. A question in the same round runs after this.
   * Timeout rejects the requests and the run continues. stopRun ends the run.
   */
  async settleApprovals(): Promise<AfterWait> {
    const { run } = this;
    const { runId, repoAccessOn, referenceDir } = run;
    const { orchestrator } = run.deps;
    if (!run.writeApprovalsOn) return 'continue';
    const listed = await orchestrator.pendingWriteApprovals(repoAccessOn ? { runId, includeAddedRepos: true } : { runId });
    const writes = listed.pending;
    const repos = repoAccessOn ? (listed.repoAccess ?? []) : [];
    const added = repoAccessOn ? (listed.reposAdded ?? []) : [];
    // Forget the added repositories once they are reported, so each addition starts at most one round.
    const clearAdded = async () => {
      if (added.length > 0) await orchestrator.clearAddedRepos({ runId });
    };
    if (writes.length === 0 && repos.length === 0) {
      await clearAdded();
      if (added.length === 0) return 'continue';
      run.addToSpec(reposAddedSection(added, referenceDir));
      run.resumedFromWait = true;
      return 'again';
    }

    const question: PendingQuestion = {
      reason: writes.length > 0 ? 'write_approval' : 'repo_access',
      question: approvalQuestion(writes, repos),
    };
    const wait = await this.askHuman(question);
    if (wait.status === 'stopped') return { ended: run.endedWhileWaiting(wait, question) };
    // The run also resumes after a timeout, so it needs the normal short lease TTL.
    if (wait.status === 'timeout') await run.workspace.heartbeat();
    const decided = decisionFrom(wait);
    await orchestrator.decideWriteApprovals({
      runId,
      ids: writes.map(item => item.id),
      ...(repos.length > 0 ? { repoAccessIds: repos.map(item => item.id) } : {}),
      ...decided,
    });
    if (writes.length > 0) run.addToSpec(writeDecisionSection(decided, writes));
    if (repos.length > 0) run.addToSpec(repoDecisionSection(decided, repos, referenceDir));
    await this.resume();
    // Repositories added from the allowlist become readable in the round after this wait.
    await clearAdded();
    return 'again';
  }

  /** What must keep running during a wait: token refresh, lease renewal, both, or nothing. */
  private tick(): WaitTick {
    const { runtime, workspace } = this.run;
    const { refreshIntervalMs } = this;
    if (!workspace.renewsLease) {
      return this.ticketAccepted ? { tick: () => this.refreshTicket(), tickIntervalMs: refreshIntervalMs } : {};
    }
    const { waitTtlMs, waitRenewMs } = workspace;
    if (!this.ticketAccepted) {
      return { tick: async () => void (await this.renewLease()), tickIntervalMs: waitRenewMs };
    }
    const refreshEvery = refreshIntervalMs ?? DEFAULT_WAIT_TICK_MS;
    const tickIntervalMs = Math.min(refreshEvery, waitRenewMs);
    const now = runtime.now ?? Date.now;
    let lastRefreshAt = now();
    let lastRenewAt = now();
    const tick = async () => {
      const current = now();
      const leaseAge = current - lastRenewAt;
      const tooOldAtNextTick = leaseAge + tickIntervalMs > Math.floor(waitTtlMs / 2);
      if ((leaseAge >= waitRenewMs || tooOldAtNextTick) && (await this.renewLease())) lastRenewAt = current;
      if (refreshEvery <= tickIntervalMs || current - lastRefreshAt >= refreshEvery) {
        lastRefreshAt = current;
        await this.refreshTicket();
      }
    };
    return { tick, tickIntervalMs };
  }

  /** A failed refresh must not fail the run: the gateway reports it on the next call. */
  private async refreshTicket(): Promise<void> {
    try {
      await this.run.deps.orchestrator.refreshUserTicket({ runId: this.run.runId });
    } catch (error) {
      this.run.runtime.log.warn('token refresh while waiting failed', { error: messageOf(error) });
    }
  }

  /** Returns false when the renewal failed, so the next tick tries again. */
  private async renewLease(): Promise<boolean> {
    const { runtime, workspace } = this.run;
    try {
      await workspace.heartbeatForWait();
      return true;
    } catch (error) {
      runtime.log.warn('workspace lease renewal while waiting failed', {
        workspaceId: workspace.id,
        error: messageOf(error),
      });
      return false;
    }
  }
}

function decisionFrom(wait: Exclude<SharedWaitOutcome<HumanAnswer>, { status: 'stopped' }>): ApprovalDecision {
  if (wait.status === 'timeout') return { decision: 'reject', reason: APPROVAL_TIMEOUT_REASON };
  const { answer, answeredBy } = wait.answer;
  return { ...parseApprovalReply(answer), ...(answeredBy ? { answeredBy } : {}) };
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
