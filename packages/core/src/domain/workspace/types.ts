import type { PatchRef } from '../shared/constants';

/**
 * Default workspace lifecycle & lease settings.
 * - Idle expiry: 7 days without activity
 * - Hard maximum lifetime: 30 days from creation
 * - Tombstone retention: 30 days after expiry or explicit destroy
 * - Lease heartbeat interval: 30 seconds
 * - Lease TTL: 2 minutes
 */
export const DEFAULT_WORKSPACE_IDLE_TTL_DAYS = 7;
export const DEFAULT_WORKSPACE_MAX_LIFETIME_DAYS = 30;
export const DEFAULT_WORKSPACE_TOMBSTONE_DAYS = 30;
export const DEFAULT_WORKSPACE_LEASE_HEARTBEAT_MS = 30_000;
export const DEFAULT_WORKSPACE_LEASE_TTL_MS = 120_000;

export const WORKSPACE_ID_RE = /^ws-[a-f0-9]{32}$/;
export const WORKSPACE_LEASE_ID_RE = /^lease-[a-f0-9]{32}$/;

export function isWorkspaceId(id: string): boolean {
  return WORKSPACE_ID_RE.test(id);
}

export function isWorkspaceLeaseId(id: string): boolean {
  return WORKSPACE_LEASE_ID_RE.test(id);
}

export type WorkspaceErrorCode =
  | 'workspace_not_found'
  | 'workspace_busy'
  | 'workspace_expired'
  | 'workspace_destroyed'
  | 'workspace_lease_lost'
  | 'workspace_lost'
  | 'snapshot_too_large'
  | 'workspace_repo_denied'
  | 'workspace_source_mismatch'
  | 'workspace_base_commit_missing';

export const WORKSPACE_ERROR_CODES: readonly WorkspaceErrorCode[] = [
  'workspace_not_found',
  'workspace_busy',
  'workspace_expired',
  'workspace_destroyed',
  'workspace_lease_lost',
  'workspace_lost',
  'snapshot_too_large',
  'workspace_repo_denied',
  'workspace_source_mismatch',
  'workspace_base_commit_missing',
] as const;

/**
 * Structured error for first-class workspace lifecycle, lease, and snapshot
 * operations. Workflow and activity layers map `code` directly to non-retryable
 * Temporal `ApplicationFailure` types.
 */
export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;

  constructor(code: WorkspaceErrorCode, message: string) {
    super(message);
    this.name = 'WorkspaceError';
    this.code = code;
  }
}

export function isWorkspaceError(error: unknown, code?: WorkspaceErrorCode): error is WorkspaceError {
  if (!(error instanceof WorkspaceError)) return false;
  return code === undefined || error.code === code;
}

/**
 * Returns true when an error (including Temporal ActivityFailure / ApplicationFailure
 * cause chains) carries the given workspace error code.
 */
export function hasWorkspaceErrorCode(error: unknown, code: WorkspaceErrorCode): boolean {
  const seen = new Set<unknown>();
  const check = (err: unknown): boolean => {
    if (!err || typeof err !== 'object' || seen.has(err)) return false;
    seen.add(err);
    const maybe = err as { code?: unknown; type?: unknown; cause?: unknown };
    if (maybe.code === code || maybe.type === code) return true;
    if (maybe.cause) return check(maybe.cause);
    return false;
  };
  return check(error);
}

/**
 * Returns true when an in-progress sandbox worktree disappeared (for example
 * when routed to a pod that does not hold the worktree). Callers must fail the
 * chain without auto-retrying and keep the previous chain-end snapshot intact.
 */
export function isWorkspaceLostError(error: unknown): boolean {
  return hasWorkspaceErrorCode(error, 'workspace_lost');
}

export type WorkspaceStatus = 'active' | 'expired' | 'destroyed';

export type WorkspaceSnapshotKind = 'scratch' | 'git';

export type WorkspaceSnapshotMeta = {
  /** Backing blob reference in the orchestrator patch/blob store. */
  patchRef: PatchRef;
  /** Whether the snapshot captured a git worktree diff or a scratch directory archive. */
  kind: WorkspaceSnapshotKind;
  /** Repository slug (`owner/name` or `group/.../name`) when the workspace has a git repo. */
  repo?: string;
  /** Base branch associated with the git repo, if any. */
  baseBranch?: string;
  /** Base commit SHA at snapshot time for git workspaces. */
  baseCommit?: string;
  /** Exported OpenCode session id for cross-pod `-s <sessionId>` resumption. */
  opencodeSessionId?: string;
  /** Compression format of the snapshot archive stored in `patchRef`. */
  compression: 'gzip';
  /** Epoch ms when the snapshot was captured. */
  createdAt: number;
};

export type WorkspaceLease = {
  leaseId: string;
  /** Workflow or delegation chain holding this lease. */
  holder: string;
  /** Epoch ms when this lease expires if not renewed by heartbeat. */
  expiresAt: number;
  /** Epoch ms of the latest heartbeat or claim. */
  heartbeatAt: number;
  /** Sandbox task queue currently hosting the live worktree, if bound. */
  sandboxQueue?: string;
  /** Worktree path on the sandbox pod, if bound. */
  worktreePath?: string;
};

export type WorkspaceRecord = {
  id: string;
  /** Verified caller subject (`sub` or entity ref) who owns this workspace. */
  owner: string;
  status: WorkspaceStatus;
  /** Primary repository associated with this workspace, if any (absent for scratch workspaces). */
  repo?: string;
  /** Base branch associated with `repo`, if any. */
  baseBranch?: string;
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number;
  /** Sliding idle expiry timestamp (epoch ms), capped by `hardExpiresAt`. */
  idleExpiresAt: number;
  /** Admin hard maximum lifetime timestamp (epoch ms) from creation. */
  hardExpiresAt: number;
  /** Epoch ms until which an expired/destroyed tombstone is retained before purge. */
  tombstoneUntil?: number;
  /** Active lease, or null when idle. */
  lease: WorkspaceLease | null;
  /** Latest committed chain-end snapshot, or null if none has been saved yet. */
  latestSnapshot: WorkspaceSnapshotMeta | null;
};

/**
 * Optional workspace binding passed into `codeAgentWorkflow`.
 * - When `leaseId` is provided, the parent workflow owns the lease and hands it
 *   to the child step: the child verifies/uses it without claiming or releasing.
 * - When `leaseId` is omitted, a standalone run claims (or creates) and releases
 *   its own lease and captures a snapshot before release.
 */
export type WorkspaceRunInput = {
  /** Existing workspace id to resume or parent-owned workspace id. */
  workspaceId?: string;
  /** Parent-delegated lease id; child reuses it without calling claimLease. */
  leaseId?: string;
  /** Start from an empty scratch directory without cloning a repo upfront. */
  scratch?: boolean;
  /** OpenCode session id to resume via `-s <sessionId>`. */
  sessionId?: string;
  /**
   * Optional already-provisioned sandbox handle handed down by a parent chain
   * so consecutive steps continue inside the same live worktree.
   */
  existingHandle?: {
    id: string;
    path: string;
    sha: string;
    sandboxQueue?: string;
  };
};
