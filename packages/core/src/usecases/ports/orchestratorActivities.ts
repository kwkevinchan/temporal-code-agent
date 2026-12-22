import type { PatchRef, RunKey } from '../../domain/shared/constants';
import type { VerifiedGrant, VerifyGrantInput } from './grantVerifier';
// TODO(refactor): migrate in subsequent layer commit
import type { DelegationTarget } from '../../delegationTypes';
// TODO(refactor): migrate in subsequent layer commit
import type {
  AcceptDelegationAuthArgs,
  DeliverDelegationResultArgs,
  DeliverDelegationResultOutput,
  PrepareChildDelegationArgs,
  PrepareChildDelegationResult,
} from '../../orchestrator/delegationActivities';
// TODO(refactor): migrate in subsequent layer commit
import type { PushResult } from '../../orchestrator/git';
// TODO(refactor): migrate in subsequent layer commit
import type { McpGatewayConfig } from '../../orchestrator/mcp/config';
// TODO(refactor): migrate in subsequent layer commit
import type { TicketTrigger } from '../../orchestrator/mcp/ticket';
// TODO(refactor): migrate in subsequent layer commit
import type {
  RepoAccessView,
  WriteApprovalDecision,
  WriteApprovalView,
} from '../../orchestrator/mcp/writeApproval';
// TODO(refactor): migrate in subsequent layer commit
import type { ProposeRepoMemoryArgs, ProposeRepoMemoryResult } from '../../orchestrator/repoMemory';
// TODO(refactor): migrate in subsequent layer commit
import type { BundleDownloadStore, RepoGrantStore } from '../../orchestrator/store';
// TODO(refactor): migrate in subsequent layer commit
import type {
  ClaimWorkspaceArgs,
  CommitWorkspaceSnapshotArgs,
  CreateWorkspaceArgs,
  DestroyWorkspaceArgs,
  HeartbeatWorkspaceArgs,
  ReleaseWorkspaceArgs,
  VerifyWorkspaceLeaseArgs,
  WorkspaceLease,
  WorkspaceRecord,
} from '../../orchestrator/workspace';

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

export type McpRuntime = {
  config: McpGatewayConfig;
  /** Absolute URL sandboxes use for `/mcp`. */
  publicUrl: string;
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
    delegationWorkflowId: string;
    maxConcurrent: number;
    requestId: string;
  }): Promise<void>;
  releaseQuotaSlot(args: { quotaWorkflowId: string; delegationWorkflowId: string }): Promise<void>;
  cancelQuotaRequest(args: { quotaWorkflowId: string; delegationWorkflowId: string }): Promise<void>;
  isWorkflowRunning(args: { workflowId: string }): Promise<{ running: boolean }>;

  // Core run activities
  verifyGrant(args: VerifyGrantInput): Promise<VerifiedGrant & { upsertSearchAttributes?: boolean }>;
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
    includeReposAdded?: boolean;
  }): Promise<PendingWriteApprovals>;
  clearAddedRepos(args: { runId: string }): Promise<void>;
  decideWriteApprovals(args: DecideWriteApprovalsArgs): Promise<{ updated: number }>;
  clearReauth(args: { runId: string }): Promise<void>;
  revokeRunKey(args: RevokeRunKeyArgs): Promise<{ usedTokens: number; toolCalls?: number }>;

  // Workspace activities
  createWorkspace(args: CreateWorkspaceArgs): Promise<{
    workspace: WorkspaceRecord;
    lease: WorkspaceLease;
    snapshotUploadUrl: string;
    heartbeatUrl: string;
    leaseHeartbeatMs: number;
    leaseTtlMs: number;
    maxSnapshotBytes: number;
    snapshotUrl?: string;
  }>;
  claimWorkspaceLease(args: ClaimWorkspaceArgs): Promise<{
    workspace: WorkspaceRecord;
    lease: WorkspaceLease;
    snapshotUploadUrl: string;
    heartbeatUrl: string;
    leaseHeartbeatMs: number;
    leaseTtlMs: number;
    maxSnapshotBytes: number;
    snapshotUrl?: string;
  }>;
  verifyWorkspaceLease(args: VerifyWorkspaceLeaseArgs): Promise<{
    workspace: WorkspaceRecord;
    lease: WorkspaceLease;
    snapshotUploadUrl: string;
    heartbeatUrl: string;
    leaseHeartbeatMs: number;
    leaseTtlMs: number;
    maxSnapshotBytes: number;
    snapshotUrl?: string;
  }>;
  heartbeatWorkspaceLease(args: HeartbeatWorkspaceArgs): Promise<WorkspaceLease>;
  commitWorkspaceSnapshot(args: CommitWorkspaceSnapshotArgs): Promise<WorkspaceRecord>;
  releaseWorkspaceLease(args: ReleaseWorkspaceArgs): Promise<WorkspaceRecord>;
  destroyWorkspace(args: DestroyWorkspaceArgs): Promise<WorkspaceRecord>;
  inspectWorkspace(args: { workspaceId: string; owner: string }): Promise<WorkspaceRecord>;
  listWorkspaces(args: { owner: string; includeTombstones?: boolean }): Promise<WorkspaceRecord[]>;
}
