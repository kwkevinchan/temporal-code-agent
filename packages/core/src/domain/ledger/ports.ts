import type { PatchRef } from '../shared/constants';
import type {
  WorkspaceLease,
  WorkspaceRecord,
  WorkspaceSnapshotMeta,
  WorkspaceStatus,
} from '../workspace/types';

export type {
  WorkspaceLease,
  WorkspaceRecord,
  WorkspaceSnapshotMeta,
  WorkspaceStatus,
};

/**
 * How a run was started, which decides whether it carries a user identity.
 * - `user`: the user started the task directly.
 * - `model`: the model dispatched it in a conversation and it was confirmed.
 * - `automatic`: everything else (CI or review triggers, schedules, runs
 *   without a user ticket). No user identity, so upstreams whose auth acts as
 *   the initiator are not available.
 */
export type RunTrigger = 'user' | 'model' | 'automatic';

export type PatchSaveOptions = {
  /** Overrides the default retention TTL for this entry (for example workspace snapshots). */
  ttlMs?: number;
  /** When true, allows arbitrary non-empty binary payloads without UTF-8 whitespace trimming checks. */
  binary?: boolean;
  /** Overrides the store-wide maxBytes limit for this entry (for example WORKSPACE_SNAPSHOT_MAX_BYTES). */
  maxBytes?: number;
};

export type PatchReadOptions = {
  /** Overrides the store-wide maxBytes validation bound when reading entries saved with a custom limit. */
  maxBytes?: number;
};

export type RunKeyRecord = {
  runId: string;
  key: string;
  expiresAt: number;
  maxTokens: number;
  used: number;
  revoked: boolean;
};

export interface ExpiringStore {
  sweepExpired?(nowMs?: number): Promise<number>;
}

/**
 * Backing store for per-run LLM proxy keys and token usage counters.
 * `addUsage` must be atomic across concurrent orchestrator replicas.
 */
export interface RunKeyStore extends ExpiringStore {
  issue(runId: string, ttlMs: number, maxTokens: number): Promise<string>;
  findByKey(key: string): Promise<RunKeyRecord | undefined>;
  addUsage(runId: string, tokens: number): Promise<{ used: number; maxTokens: number } | undefined>;
  /** Returns the issued key so revoke-and-accumulate can be idempotent per key. */
  revoke(runId: string): Promise<{ used: number; key: string } | undefined>;
}

/**
 * Backing store for out-of-history coder patches and workspace snapshots.
 * Implementations enforce size limits and SHA-256 verification on read.
 */
export interface PatchStoreBackend extends ExpiringStore {
  readonly maxBytes: number;
  save(data: Buffer, options?: PatchSaveOptions): Promise<PatchRef>;
  readVerified(ref: PatchRef, options?: PatchReadOptions): Promise<Buffer>;
  remove(id: string): Promise<void>;
}

/**
 * Backing store for consumed grant `jti` values to prevent replay across
 * orchestrator restarts and replicas.
 */
export interface JtiStore extends ExpiringStore {
  /**
   * Atomically records `jti` until `expiresAtMs`.
   * Returns `true` on first use (or idempotent retry with the same non-empty
   * `runKey`), and `false` if already consumed by another run before expiry.
   */
  consume(jti: string, expiresAtMs: number, runKey: string): Promise<boolean>;
}

/** Call-log rows older than this are deleted by `sweepExpired`. */
export const MCP_CALL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * `pending` is an in-flight reservation, not a final outcome. It counts as a
 * call so another replica cannot pass the same check, and it is updated in
 * place when the upstream answers.
 *
 * Counted toward the per-run call limit: `success`, `error`, `timeout`,
 * `pending`, and `over_limit` only when `bytes > 0` (the response itself was
 * too large). Not counted: `blocked`, `denied`, and `over_limit` with
 * `bytes === 0` (rejected before the call was forwarded).
 * Byte usage is the sum of `bytes` on the counted rows. `pending` is inserted
 * with 0 and updated when the response is known. In-flight responses can
 * therefore pass the byte check together; the call count cannot.
 */
export type McpCallOutcome =
  | 'success'
  | 'blocked'
  | 'over_limit'
  | 'timeout'
  | 'error'
  | 'denied'
  | 'pending';

export type McpRunRecord = {
  runId: string;
  /** `requestedBy` from a verified grant; null for runs without one. */
  initiator: string | null;
  verified: boolean;
  upstreams: string[];
  expiresAt: number;
};

export type McpRunRegister = {
  runId: string;
  initiator: string | null;
  verified: boolean;
  upstreams: readonly string[];
  ttlMs: number;
};

/**
 * Per-run MCP context, separate from the run key.
 * `register` is insert-once (`ON CONFLICT DO NOTHING`): a later key reissue
 * for the same runId must not change initiator, verified, or the upstream list.
 * Kept so rows written before the shared run table can still be read as a
 * fallback from `RunContextSource`. New registrations go to {@link RunStore}.
 */
export interface McpRunStore extends ExpiringStore {
  register(input: McpRunRegister): Promise<McpRunRecord>;
  find(runId: string): Promise<McpRunRecord | undefined>;
}

export type RunWaitState = {
  waiting: boolean;
  /** Pending-question reason only; never the human's answer text. */
  reason: string | null;
};

/**
 * Run-level state: MCP context, token usage across keys, waiting metadata.
 * Key material and per-key used live on {@link RunKeyRecord}. `extra` holds the
 * encrypted user ticket (`extra.ticket`), the re-login mark
 * (`extra.reauthRequired`), write-approval and repository-access requests
 * (`extra.writeApprovals`), and the run's readable repositories (`extra.repos`,
 * a list of `{repo, branch}`). It never holds a plaintext token. Arguments on
 * a write approval are redacted. A missing `repos` array means the run was
 * created before repository access was enabled.
 */
export type RunRecord = {
  runId: string;
  trigger: RunTrigger;
  initiator: string | null;
  verified: boolean;
  upstreams: string[];
  /** Original token budget; insert-once. */
  maxTokens: number;
  /** Sum of `used` from revoked keys. */
  usedTokens: number;
  /** Last key whose used was added; makes accumulate-on-revoke idempotent. */
  accumulatedKey: string | null;
  waiting: boolean;
  waitReason: string | null;
  expiresAt: number;
  extra: Record<string, unknown>;
};

export type RunRegister = {
  runId: string;
  trigger: RunTrigger;
  initiator: string | null;
  verified: boolean;
  upstreams: readonly string[];
  maxTokens: number;
  ttlMs: number;
};

/**
 * Writes applied before a {@link RunStore.lockRun} transaction commits.
 * `extra` replaces the whole JSON object. `trigger` is set only when present,
 * so a key reissue that does not pass it leaves the column alone.
 */
export type RunLockUpdate = {
  extra?: Record<string, unknown>;
  trigger?: RunRecord['trigger'];
};

export interface RunStore extends ExpiringStore {
  /**
   * Insert-once for trigger, initiator, verified, upstreams, and maxTokens.
   * A later reissue must not change those fields. Extending expiry is
   * {@link extendExpiry}, never this insert.
   */
  register(input: RunRegister): Promise<RunRecord>;
  find(runId: string, options?: { includeExpired?: boolean }): Promise<RunRecord | undefined>;
  /** Align expiry with now+ttlMs, never shorten. */
  extendExpiry(runId: string, ttlMs: number): Promise<void>;
  /**
   * Add `used` from one issued key onto the run total. Idempotent per `key`:
   * an activity retry of revoke passes the same key and must not double-count.
   * A later reissue uses a new key, so its used is added separately.
   */
  accumulateUsage(runId: string, key: string, used: number): Promise<{ usedTokens: number } | undefined>;
  setWaiting(runId: string, waiting: RunWaitState | null): Promise<void>;
  /**
   * Serialize work on one run row. The callback sees the row as it is after
   * the lock is taken (re-read, not a snapshot from before the wait).
   * Postgres uses `SELECT ... FOR UPDATE`. The memory store uses a per-run mutex.
   * `update` is written before the lock is released. Omit it to leave the row unchanged.
   */
  lockRun<T>(
    runId: string,
    fn: (record: RunRecord | undefined) => Promise<{ result: T; update?: RunLockUpdate }>,
  ): Promise<T>;
}

export type McpCallLogRecord = {
  id: string;
  runId: string;
  initiator: string | null;
  upstream: string | null;
  tool: string;
  /** Redacted, then truncated. */
  params: unknown;
  /** Upstream content items, or 0 when the gateway produced the result itself. */
  resultCount: number;
  /** Upstream response body bytes read for a forwarded tools/call. */
  bytes: number;
  durationMs: number;
  outcome: McpCallOutcome;
  createdAt: number;
};

export type McpCallUsage = {
  calls: number;
  bytes: number;
};

export type McpReserveResult =
  | { ok: true; id: string }
  | { ok: false; reason: 'calls' | 'bytes'; scope: 'run' | 'upstream' };

export type McpCallDraft = {
  runId: string;
  initiator: string | null;
  upstream: string | null;
  tool: string;
  params: unknown;
  resultCount: number;
  bytes: number;
  durationMs: number;
  outcome: Exclude<McpCallOutcome, 'pending'>;
};

/**
 * One row per agent `tools/call`, including denied and blocked calls.
 * `tools/list` fan-out is not logged. Retention is {@link MCP_CALL_RETENTION_MS}.
 */
export interface McpCallLogStore extends ExpiringStore {
  /** Deletes rows older than {@link MCP_CALL_RETENTION_MS}. */
  sweepExpired(nowMs?: number): Promise<number>;
  append(entry: McpCallDraft): Promise<McpCallLogRecord>;
  /**
   * Under a per-run lock, either insert `pending` or, when the budget is
   * already spent, insert `over_limit` with bytes 0 and return ok: false.
   * Postgres takes `pg_advisory_xact_lock(hashtextextended(run_id, 0))`.
   */
  reserveOrReject(args: {
    runId: string;
    initiator: string | null;
    upstream: string | null;
    tool: string;
    params: unknown;
    /** Limits on this upstream's usage within the run. */
    maxCalls: number;
    maxBytes: number;
    /** Limits on the whole run across all upstreams. Not checked when omitted. */
    runMaxCalls?: number;
    runMaxBytes?: number;
  }): Promise<McpReserveResult>;
  finalize(
    id: string,
    patch: {
      outcome: Exclude<McpCallOutcome, 'pending'>;
      bytes: number;
      durationMs: number;
      resultCount: number;
    },
  ): Promise<void>;
  usage(runId: string): Promise<McpCallUsage>;
  listByRun(runId: string): Promise<McpCallLogRecord[]>;
}

export type RepoGrantDecision = 'granted' | 'rejected';
export type RepoGrantRequester = 'dispatch' | 'agent';

/** One grant or rejection. Never a key or a token. */
export type RepoGrantRecord = {
  id: string;
  runId: string;
  repo: string;
  branch: string;
  requester: RepoGrantRequester;
  /** Set for a dispatch grant. Null when the requester is the agent. */
  initiator: string | null;
  /** `allowlist`, the self-reported `answeredBy`, or `timeout`. */
  approver: string;
  decision: RepoGrantDecision;
  reason: string | null;
  createdAt: number;
};

export type RepoGrantDraft = {
  runId: string;
  repo: string;
  branch: string;
  requester: RepoGrantRequester;
  initiator: string | null;
  approver: string;
  decision: RepoGrantDecision;
  reason: string | null;
  expiresAt: number;
};

export interface RepoGrantStore extends ExpiringStore {
  record(input: RepoGrantDraft): Promise<RepoGrantRecord>;
  listRepoGrantsByRun(runId: string): Promise<RepoGrantRecord[]>;
}

/** One successful bundle download. Never a key or a token. */
export type BundleDownloadRecord = {
  id: string;
  runId: string;
  repo: string;
  branch: string;
  createdAt: number;
};

export interface BundleDownloadStore extends ExpiringStore {
  record(input: { runId: string; repo: string; branch: string; expiresAt: number }): Promise<BundleDownloadRecord>;
  listBundleDownloadsByRun(runId: string): Promise<BundleDownloadRecord[]>;
}

export type CreateWorkspaceStoreInput = {
  owner: string;
  repo?: string;
  baseBranch?: string;
  idleTtlMs: number;
  maxLifetimeMs: number;
  /** When set, atomically creates the workspace with an active lease for this holder. */
  initialLease?: {
    holder: string;
    leaseTtlMs: number;
    sandboxQueue?: string;
    worktreePath?: string;
  };
};

export type ClaimWorkspaceLeaseStoreInput = {
  workspaceId: string;
  owner: string;
  holder: string;
  leaseTtlMs: number;
  idleTtlMs: number;
  tombstoneTtlMs: number;
  sandboxQueue?: string;
  worktreePath?: string;
};

export type VerifyWorkspaceLeaseStoreInput = {
  workspaceId: string;
  owner: string;
  leaseId: string;
  tombstoneTtlMs: number;
  /** When set, verifies that the active lease is bound to this exact worktree path. */
  expectedWorktreePath?: string;
  /** When set, verifies that the active lease is bound to this exact sandbox queue. */
  expectedSandboxQueue?: string;
};

export type HeartbeatWorkspaceLeaseStoreInput = {
  workspaceId: string;
  owner: string;
  leaseId: string;
  leaseTtlMs: number;
  idleTtlMs: number;
  tombstoneTtlMs: number;
  sandboxQueue?: string;
  worktreePath?: string;
};

export type SaveWorkspaceSnapshotStoreInput = {
  workspaceId: string;
  owner: string;
  leaseId: string;
  snapshot: WorkspaceSnapshotMeta;
  repo?: string;
  baseBranch?: string;
};

export type ReleaseWorkspaceLeaseStoreInput = {
  workspaceId: string;
  owner: string;
  leaseId: string;
  idleTtlMs: number;
};

export type DestroyWorkspaceStoreInput = {
  workspaceId: string;
  owner: string;
  tombstoneTtlMs: number;
  force?: boolean;
};

export type WorkspaceSweepResult = {
  /** Active workspaces transitioned to expired tombstones. */
  expired: number;
  /** Expired/destroyed tombstones purged past `tombstoneUntil`. */
  purgedTombstones: number;
  /** Patch/blob ids orphaned by newly expired workspaces so callers can delete them. */
  expiredSnapshotIds: string[];
};

/**
 * First-class workspace resource store with atomic lease management, sliding
 * idle TTL, admin max lifetime, and tombstone retention.
 *
 * Owner isolation rule: any lookup or mutation whose `owner` does not match
 * the stored owner throws `WorkspaceError('workspace_not_found')` so callers
 * cannot probe other users' workspace ids.
 */
export interface WorkspaceStore extends ExpiringStore {
  create(input: CreateWorkspaceStoreInput): Promise<{ workspace: WorkspaceRecord; lease?: WorkspaceLease }>;
  /** Returns the workspace (including expired/destroyed tombstones) for its owner, or throws `workspace_not_found`. */
  inspect(workspaceId: string, owner: string, tombstoneTtlMs?: number): Promise<WorkspaceRecord>;
  /** Lists workspaces owned by `owner`. By default excludes tombstones unless `includeTombstones` is true. */
  listByOwner(
    owner: string,
    options?: { includeTombstones?: boolean; tombstoneTtlMs?: number },
  ): Promise<WorkspaceRecord[]>;
  /** Atomically claims (or idempotently renews for the same holder) a lease on an active workspace. */
  claimLease(input: ClaimWorkspaceLeaseStoreInput): Promise<{ workspace: WorkspaceRecord; lease: WorkspaceLease }>;
  /** Verifies an existing parent-delegated lease without claiming a new one. */
  verifyLease(input: VerifyWorkspaceLeaseStoreInput): Promise<{ workspace: WorkspaceRecord; lease: WorkspaceLease }>;
  /** Extends an active lease and slides idle expiry (capped by hardExpiresAt). */
  heartbeatLease(input: HeartbeatWorkspaceLeaseStoreInput): Promise<WorkspaceLease>;
  /** Commits a new chain-end snapshot metadata pointer; returns the previous snapshot patch id if replaced. */
  saveSnapshot(
    input: SaveWorkspaceSnapshotStoreInput,
  ): Promise<{ workspace: WorkspaceRecord; previousSnapshotId?: string }>;
  /** Releases a held lease; idempotent if already released. */
  releaseLease(input: ReleaseWorkspaceLeaseStoreInput): Promise<WorkspaceRecord>;
  /** Marks a workspace destroyed with tombstone retention; returns removed snapshot patch id if any. */
  destroy(
    input: DestroyWorkspaceStoreInput,
  ): Promise<{ workspace: WorkspaceRecord; removedSnapshotId?: string }>;
  /** Transitions expired active workspaces to tombstones and purges tombstones past `tombstoneUntil`. */
  sweepWorkspaces(tombstoneTtlMs: number, nowMs?: number): Promise<WorkspaceSweepResult>;
  sweepExpired(nowMs?: number): Promise<number>;
}

export type SweepExpiredResult = {
  runKeys: number;
  patches: number;
  jtis: number;
  mcpRuns: number;
  mcpCalls: number;
  runs: number;
  repoGrants: number;
  bundleDownloads: number;
  workspaces: number;
};

export type OrchestratorStores = {
  readonly kind: 'memory' | 'postgres';
  readonly runKeys: RunKeyStore;
  readonly patches: PatchStoreBackend;
  readonly jtis: JtiStore;
  readonly mcpRuns: McpRunStore;
  readonly mcpCalls: McpCallLogStore;
  readonly runs: RunStore;
  readonly repoGrants: RepoGrantStore;
  readonly bundleDownloads: BundleDownloadStore;
  readonly workspaces: WorkspaceStore;
  sweepExpired(nowMs?: number): Promise<SweepExpiredResult>;
  close(): Promise<void>;
};
