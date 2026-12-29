import type { CodeAgentInput } from '../../domain/contracts/input';
import { UNLIMITED, type BudgetValue } from '../../domain/delegation/types';
import {
  DEFAULT_CODE_AGENT_MAX_TOKENS_PER_ATTEMPT,
  DEFAULT_HUMAN_ANSWER_TIMEOUT_HOURS,
  DEFAULT_MAX_VERIFY_ATTEMPTS,
  MAX_RUN_COUNT,
  type AgentResult,
  type VerifyResult,
} from '../../domain/shared/constants';
import type { CodeAgentResult } from '../../domain/shared/coderResult';
import type { VerifiedGrant } from '../ports/grantVerifier';
import type { OrchestratorActivities, VerifyGrantSettings } from '../ports/orchestratorActivities';
import type { SandboxHandle, SandboxProvider } from '../ports/sandboxProvider';
import type { WaitRuntime } from '../ports/workflowRuntime';
import { RunKeys } from './runKeys';
import {
  appendToSpec,
  questionEndedSummary,
  verifyFailedSummary,
  waitEndedLine,
  type Artifact,
} from './runText';
import type { HumanAnswer, PendingQuestion, SharedWaitOutcome } from './waitLoop';
import { WorkspaceSession, type WorkspaceActivities } from './workspaceSession';

export const MAX_SANDBOX_RETRIES = 2;
const ATTEMPT_TTL_SECONDS = 45 * 60;

export type CodeAgentWorkflowDeps = {
  orchestrator: Pick<
    OrchestratorActivities,
    | 'verifyGrant'
    | 'issueRunKey'
    | 'sourceFor'
    | 'revokeRunKey'
    | 'acceptTicket'
    | 'refreshUserTicket'
    | 'reauthStatus'
    | 'acceptReauthTicket'
    | 'clearReauth'
    | 'pendingWriteApprovals'
    | 'decideWriteApprovals'
    | 'clearAddedRepos'
  > &
    WorkspaceActivities;
  git: Pick<OrchestratorActivities, 'pushAndOpenPR' | 'countAgentRevisions'> &
    Partial<Pick<OrchestratorActivities, 'branchLinks' | 'proposeRepoMemory'>>;
  sandboxProvider: SandboxProvider;
  workflowInfo: () => { workflowId: string; runId: string };
  nonCancellable: <T>(fn: () => Promise<T>) => Promise<T>;
  runtime?: WaitRuntime;
};

/** Settings and progress of one code agent run. */
export class CodeAgentRun {
  readonly coder: boolean;
  readonly scratchOnly: boolean;
  readonly maxAttempts: number;
  readonly runId: string;
  readonly workflowId: string;
  readonly taskId: string;
  /** The verified initiator. Null when the grant was not verified. */
  readonly requestedBy: string | null;
  readonly checkoutBranch: string;
  readonly maxTokens: BudgetValue;
  readonly ttlSeconds: number;
  readonly waitTimeoutMs: number;
  readonly keys: RunKeys;
  readonly workspace: WorkspaceSession;
  /** Replay markers. Set once `patched()` has been called, before the sandbox loop. */
  writeApprovalsOn = false;
  repoAccessOn = false;

  spec: string;
  handle?: SandboxHandle;
  result?: AgentResult;
  artifacts: Artifact[] = [];
  /** Candidate learnings from every round of the current sandbox attempt; the sandbox deletes each file after reading it. */
  memoryCandidates = '';
  /** The newest pull request text of the current sandbox attempt. */
  prTitle?: string;
  prBody?: string;
  prTemplate?: string;
  verifyPassed = true;
  lastVerify?: VerifyResult;
  completedRounds = 0;
  /** After a wait the run depends on this sandbox's worktree and cannot fail over. */
  resumedFromWait = false;

  constructor(
    readonly input: CodeAgentInput,
    readonly deps: CodeAgentWorkflowDeps,
    readonly runtime: WaitRuntime,
    grant: VerifiedGrant & VerifyGrantSettings,
    info: { workflowId: string; runId: string },
  ) {
    this.coder = input.role === 'coder';
    this.scratchOnly = Boolean(input.workspace?.scratch && !input.repo);
    this.maxAttempts = input.maxVerifyAttempts ?? DEFAULT_MAX_VERIFY_ATTEMPTS;
    this.runId = `${info.workflowId}/${info.runId}`;
    this.workflowId = info.workflowId;
    this.taskId = info.runId.replace(/-/g, '').slice(-12).toLowerCase();
    this.requestedBy = grant.verified ? grant.requestedBy : null;
    this.checkoutBranch = this.coder && input.targetBranch ? input.targetBranch : input.baseBranch;
    const perAttempt = grant.codeAgentMaxTokensPerAttempt ?? DEFAULT_CODE_AGENT_MAX_TOKENS_PER_ATTEMPT;
    this.maxTokens =
      perAttempt === UNLIMITED ? UNLIMITED : Math.min(perAttempt * (this.coder ? this.maxAttempts : 1), MAX_RUN_COUNT);
    // The TTL covers every failover attempt, because each one restarts the verify rounds.
    // The token budget is shared across them, and the final revoke ends the key at once.
    this.ttlSeconds =
      (MAX_SANDBOX_RETRIES + 1) * (this.coder ? this.maxAttempts * 60 * 60 : ATTEMPT_TTL_SECONDS);
    this.waitTimeoutMs = (input.humanAnswerTimeoutHours ?? DEFAULT_HUMAN_ANSWER_TIMEOUT_HOURS) * 3600 * 1000;
    this.keys = new RunKeys(
      deps.orchestrator,
      {
        runId: this.runId,
        ttlSeconds: this.ttlSeconds,
        maxTokens: this.tokenCeiling,
        // The initiator comes only from a verified grant; the input on its own is never trusted.
        mcp: { verified: grant.verified, requestedBy: this.requestedBy },
      },
      this.waitTimeoutSeconds,
    );
    this.workspace = new WorkspaceSession(input, deps.orchestrator, this.waitTimeoutMs);
    this.spec = input.spec;
  }

  /** The limit for the run key. As in a delegation, `unlimited` ends at the largest count of a run counter. */
  get tokenCeiling(): number {
    return this.maxTokens === UNLIMITED ? MAX_RUN_COUNT : this.maxTokens;
  }

  get waitTimeoutSeconds(): number {
    return Math.ceil(this.waitTimeoutMs / 1000);
  }

  /** Directory for reference repositories, relative to the workspace root. */
  get referenceDir(): string {
    return `refs/${this.input.workspaceKey}/${this.taskId}`;
  }

  addToSpec(section: string): void {
    this.spec = appendToSpec(this.spec, section);
  }

  /** Clears what an earlier sandbox attempt produced. */
  startAttempt(): void {
    this.artifacts = [];
    this.memoryCandidates = '';
    this.prTitle = this.prBody = this.prTemplate = undefined;
    this.restartVerification();
    this.verifyPassed = !this.coder || this.scratchOnly;
  }

  /** The work must pass verification again, because the run got new instructions. */
  restartVerification(): void {
    this.verifyPassed = false;
    this.lastVerify = undefined;
    this.completedRounds = 0;
  }

  /** The result of a run that ends in a wait. */
  endedWhileWaiting(
    wait: Exclude<SharedWaitOutcome<HumanAnswer>, { status: 'answered' }>,
    { reason, question }: Pick<PendingQuestion, 'question'> & Partial<PendingQuestion>,
  ): CodeAgentResult {
    const ending = waitEndedLine(wait);
    return {
      summary: reason === 'verify_failed' ? verifyFailedSummary(this, ending) : questionEndedSummary(question, ending),
      artifacts: [...this.artifacts],
      usedTokens: 0,
      reason: wait.status === 'stopped' ? 'stopped' : 'human_answer_timeout',
    };
  }
}
