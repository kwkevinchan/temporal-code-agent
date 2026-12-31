import type { TokenDetail } from '../../domain/shared/tokenDetail';
import type { PatchRef, RunKey } from '../../domain/shared/constants';
import type { VerifiedGrant, VerifyGrantInput } from './grantVerifier';
import type {
  BudgetValue,
  DelegationCeilings,
  DelegationFinalResult,
  DelegationResultDeliveryConfig,
  DelegationTarget,
} from '../../domain/delegation/types';
import type { TicketTrigger } from './tokenExchange';
import type { RepoAccessView, WriteApprovalDecision, WriteApprovalView } from '../../domain/security/approvalRecords';
import type { BundleDownloadStore, RepoGrantStore } from '../../domain/ledger/ports';
import type {
  ClaimWorkspaceArgs,
  CommitWorkspaceSnapshotArgs,
  CreateWorkspaceArgs,
  DestroyWorkspaceArgs,
  HeartbeatWorkspaceArgs,
  ReleaseWorkspaceArgs,
  VerifyWorkspaceLeaseArgs,
} from '../workspace/workspaceService';
import type { WorkspaceLease, WorkspaceRecord } from '../../domain/workspace/types';

/** Settings that a workflow gets with its first activity result. Each one is missing when it has its default. */
export type VerifyGrantSettings = {
  upsertSearchAttributes?: boolean;
  delegationCeilings?: DelegationCeilings;
  /** Omitted when unset, and absent in older histories: the default applies. */
  codeAgentMaxTokensPerAttempt?: BudgetValue;
};

export type PushResult = {
  branchUrl: string;
  compareUrl: string;
  sha: string;
  files: string[];
  changeUrl?: string;
  changeNumber?: number;
};

export type ProposeRepoMemoryArgs = {
  repo: string;
  baseBranch: string;
  branch: string;
  spec: string;
  summary: string;
  files: string[];
  memoryCandidates?: string;
  changeUrl?: string;
  branchUrl?: string;
};

export type ProposeRepoMemoryResult = {
  status: 'disabled' | 'skipped' | 'committed' | 'error';
  reason?: string;
  sha?: string;
  files?: string[];
  changeUrl?: string;
  branchUrl?: string;
};

export type IssueRunKeyArgs = {
  runId: string;
  ttlSeconds: number;
  maxTokens: number;
  /**
   * Present when the workflow was started on a worker that knows about MCP.
   * Omitted for runs already in flight. Never carries an upstream token.
   */
  mcp?: { verified: boolean; requestedBy?: string | null };
  /**
   * Target repository, passed only when the `repo-access` patch is present.
   * The first key of the run records it on `extra.repos` when it is readable.
   * A reissue passes the same values and does not reset the list.
   */
  repo?: string;
  branch?: string;
  /** Optional per-run MCP tool call ceiling enforced in real time by the MCP gateway. */
  maxToolCalls?: number;
  /** Parent delegation workflow id recorded on the run row so sandbox agents can invoke addStep. */
  delegationWorkflowId?: string;
  /** Confirmed plan workflow targets keyed by entityRef for orchestrator-side agent addStep target resolution. */
  delegationAllowedTargets?: Record<string, DelegationTarget>;
};

/** Ciphertext only. Plaintext tokens must not appear in activity arguments or results. */
export type AcceptTicketArgs = {
  runId: string;
  workflowId: string;
  verified: boolean;
  requestedBy: string | null;
  ticket?: string;
  maxTokens: number;
  ttlSeconds: number;
};

export type AcceptTicketResult = {
  accepted: boolean;
  trigger?: TicketTrigger;
  refreshIntervalMs?: number;
};

export type ReauthStatus = {
  trigger: 'user' | 'model' | 'automatic';
  pending?: { upstream: string; at: string };
};

export type AcceptReauthArgs = {
  runId: string;
  workflowId: string;
  requestedBy: string | null;
  /** Ciphertext from the `reauth` signal. */
  ticket: string;
};

export type PendingWriteApprovals = {
  pending: WriteApprovalView[];
  /** Omitted when this round has no pending repository requests. */
  repoAccess?: RepoAccessView[];
  /**
   * Repositories the tool added from the allowlist during the round. Omitted
   * when there are none. Present only when asked for.
   */
  reposAdded?: Array<{ repo: string; branch: string }>;
};

export type DecideWriteApprovalsArgs = {
  runId: string;
  /** Pending write ids from this wait. A retry that finds them already decided updates nothing. */
  ids: string[];
  /** Pending repository-access ids decided by the same reply. Omitted on a write-only wait. */
  repoAccessIds?: string[];
  decision: WriteApprovalDecision;
  reason?: string;
  /** Self-reported. Omitted when the signal did not include it, including a timeout. */
  answeredBy?: string;
};

export type RepoAuditStores = {
  grants: RepoGrantStore;
  downloads: BundleDownloadStore;
};

export type RevokeRunKeyArgs = {
  runId: string;
  /** Extend the run row so it outlives this wait (never shortens). */
  extendTtlSeconds?: number;
  /** Waiting metadata; null clears it. Never includes answer text. */
  waiting?: { waiting: boolean; reason: string | null } | null;
};

/** A workspace with its lease and what a sandbox needs to renew it and upload snapshots. */
export type LeasedWorkspace = {
  workspace: WorkspaceRecord;
  lease: WorkspaceLease;
  snapshotUploadUrl: string;
  heartbeatUrl: string;
  leaseHeartbeatMs: number;
  leaseTtlMs: number;
  maxSnapshotBytes: number;
  snapshotUrl?: string;
};

export type AcceptDelegationAuthArgs = {
  runId: string;
  workflowId: string;
  verified: boolean;
  owner: string;
  /** JWE compact ciphertext containing the offline refresh token (never plaintext). */
  ticket?: string;
  maxTokens: number;
  ttlSeconds: number;
};

export type PrepareChildDelegationArgs = {
  parentRunId: string;
  childWorkflowId: string;
  owner: string;
  approvedBy?: string;
  verified: boolean;
};

export type PrepareChildDelegationResult = {
  grant?: string;
  ticket?: string;
};

export type DeliverDelegationResultArgs = {
  runId: string;
  owner: string;
  delivery: DelegationResultDeliveryConfig;
  result: DelegationFinalResult;
};

export type DeliverDelegationResultOutput = {
  delivered: boolean;
  statusCode?: number;
  error?: string;
};

export interface OrchestratorActivities {
  // Delegation activities
  acceptDelegationAuth(args: AcceptDelegationAuthArgs): Promise<{ accepted: boolean }>;
  extendDelegationRunExpiry(args: { runId: string; ttlSeconds: number }): Promise<void>;
  prepareChildDelegation(args: PrepareChildDelegationArgs): Promise<PrepareChildDelegationResult>;
  revokeDelegationAuth(args: { runId: string }): Promise<{ revoked: boolean }>;
  runToolCallCount(args: { runId: string }): Promise<{ calls: number; bytes: number }>;
  deliverDelegationResult(args: DeliverDelegationResultArgs): Promise<DeliverDelegationResultOutput>;
  requestQuotaSlot(args: {
    quotaWorkflowId: string;
    owner: string;
    maxConcurrent?: number;
    delegationWorkflowId: string;
    taskQueue: string;
  }): Promise<void>;
  releaseQuotaSlot(args: { quotaWorkflowId: string; delegationWorkflowId: string }): Promise<void>;
  cancelQuotaRequest(args: { quotaWorkflowId: string; delegationWorkflowId: string }): Promise<void>;
  isWorkflowRunning(args: { workflowId: string }): Promise<{ running: boolean }>;

  // Core run activities
  verifyGrant(args: VerifyGrantInput): Promise<VerifiedGrant & VerifyGrantSettings>;
  issueRunKey(args: IssueRunKeyArgs): Promise<RunKey>;
  discoverSandboxes(): Promise<string[]>;
  sourceFor(args: {
    runId?: string;
    repo: string;
    branch: string;
    baseCommit?: string;
  }): Promise<{ bundleUrl?: string }>;
  pushAndOpenPR(args: {
    repo: string;
    baseBranch: string;
    branch: string;
    patchRef: PatchRef;
    title: string;
    revise?: boolean;
    /** Description template of a new PR/MR; the placeholders are filled when the patch is applied. */
    body?: string;
    summary?: string;
    verification?: string;
    workflowId?: string;
  }): Promise<PushResult>;
  branchLinks(args: {
    repo: string;
    baseBranch: string;
    branch: string;
  }): Promise<{ branchUrl?: string; changeUrl?: string }>;
  countAgentRevisions(args: {
    repo: string;
    baseBranch: string;
    targetBranch: string;
  }): Promise<number>;
  proposeRepoMemory(args: ProposeRepoMemoryArgs): Promise<ProposeRepoMemoryResult>;
  acceptTicket(args: AcceptTicketArgs): Promise<AcceptTicketResult>;
  refreshUserTicket(args: { runId: string }): Promise<{ ok: boolean }>;
  reauthStatus(args: { runId: string }): Promise<ReauthStatus>;
  acceptReauthTicket(args: AcceptReauthArgs): Promise<{ accepted: boolean }>;
  pendingWriteApprovals(args: {
    runId: string;
    /** Also report repositories added from the allowlist during the round. */
    includeAddedRepos?: boolean;
  }): Promise<PendingWriteApprovals>;
  clearAddedRepos(args: { runId: string }): Promise<void>;
  decideWriteApprovals(args: DecideWriteApprovalsArgs): Promise<{ updated: number }>;
  clearReauth(args: { runId: string }): Promise<void>;
  revokeRunKey(args: RevokeRunKeyArgs): Promise<{ usedTokens: number; toolCalls?: number } & TokenDetail>;

  // Workspace activities
  createWorkspace(
    args: CreateWorkspaceArgs,
  ): Promise<Omit<LeasedWorkspace, 'lease'> & { lease?: WorkspaceLease }>;
  claimWorkspaceLease(args: ClaimWorkspaceArgs): Promise<LeasedWorkspace>;
  verifyWorkspaceLease(args: VerifyWorkspaceLeaseArgs): Promise<LeasedWorkspace>;
  heartbeatWorkspaceLease(args: HeartbeatWorkspaceArgs): Promise<WorkspaceLease>;
  commitWorkspaceSnapshot(args: CommitWorkspaceSnapshotArgs): Promise<WorkspaceRecord>;
  releaseWorkspaceLease(args: ReleaseWorkspaceArgs): Promise<WorkspaceRecord>;
  destroyWorkspace(args: DestroyWorkspaceArgs): Promise<WorkspaceRecord>;
  inspectWorkspace(args: { workspaceId: string; owner: string }): Promise<WorkspaceRecord>;
  listWorkspaces(args: { owner: string; includeTombstones?: boolean }): Promise<WorkspaceRecord[]>;
}
