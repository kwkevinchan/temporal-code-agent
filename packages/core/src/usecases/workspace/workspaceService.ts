import { DEFAULT_MAX_PATCH_BYTES, type PatchRef } from '../../domain/shared/constants';
import {
  DEFAULT_WORKSPACE_IDLE_TTL_DAYS,
  DEFAULT_WORKSPACE_LEASE_HEARTBEAT_MS,
  DEFAULT_WORKSPACE_LEASE_TTL_MS,
  DEFAULT_WORKSPACE_MAX_LIFETIME_DAYS,
  DEFAULT_WORKSPACE_TOMBSTONE_DAYS,
  WorkspaceError,
  type WorkspaceLease,
  type WorkspaceRecord,
  type WorkspaceSnapshotKind,
  type WorkspaceSnapshotMeta,
} from '../../domain/workspace/types';
import type { PatchStoreBackend, WorkspaceStore, WorkspaceSweepResult } from '../../domain/ledger/ports';

const DAY_MS = 24 * 3600_000;

export type WorkspaceServiceConfig = {
  idleTtlMs: number;
  maxLifetimeMs: number;
  tombstoneTtlMs: number;
  leaseTtlMs: number;
  leaseHeartbeatMs: number;
  maxSnapshotBytes: number;
};

export type RepoAccessChecker = (args: {
  owner: string;
  repo: string;
  baseBranch?: string;
}) => boolean | Promise<boolean>;

export type WorkspaceServiceOptions = {
  workspaces: WorkspaceStore;
  patches: PatchStoreBackend;
  config?: Partial<WorkspaceServiceConfig>;
  /** Re-checks repository permission whenever a workspace bound to a repo is resumed. */
  checkRepoAccess?: RepoAccessChecker;
  now?: () => number;
};

export type CreateWorkspaceArgs = {
  owner: string;
  repo?: string;
  baseBranch?: string;
  /** When set, atomically claims an initial lease for this holder. */
  holder?: string;
  sandboxQueue?: string;
  worktreePath?: string;
};

export type ClaimWorkspaceArgs = {
  workspaceId: string;
  owner: string;
  holder: string;
  /** Optional repo override to re-verify in addition to any repo stored on the workspace. */
  repo?: string;
  baseBranch?: string;
  sandboxQueue?: string;
  worktreePath?: string;
};

/** Names one lease held by the owner of a workspace. */
export type ReleaseWorkspaceArgs = {
  workspaceId: string;
  owner: string;
  leaseId: string;
};

export type VerifyWorkspaceLeaseArgs = ReleaseWorkspaceArgs & {
  repo?: string;
  baseBranch?: string;
  expectedWorktreePath?: string;
  expectedSandboxQueue?: string;
};

export type HeartbeatWorkspaceArgs = ReleaseWorkspaceArgs & {
  sandboxQueue?: string;
  worktreePath?: string;
  /**
   * Optional override for the renewed lease TTL in milliseconds (used to cover
   * long human/reauth/approval waits in a single heartbeat without bloating
   * workflow history). Clamped between `config.leaseTtlMs` and `config.maxLifetimeMs`.
   */
  leaseTtlMs?: number;
  /** Set by a child that uses the lease of its parent: the parent may have set a longer TTL. */
  keepLonger?: boolean;
};

export type SaveWorkspaceSnapshotBlobArgs = ReleaseWorkspaceArgs & {
  archive: Buffer;
  kind: WorkspaceSnapshotKind;
  repo?: string;
  baseBranch?: string;
  baseCommit?: string;
  opencodeSessionId?: string;
};

export type CommitWorkspaceSnapshotArgs = ReleaseWorkspaceArgs & {
  snapshot: WorkspaceSnapshotMeta;
  repo?: string;
  baseBranch?: string;
};

export type DestroyWorkspaceArgs = {
  workspaceId: string;
  owner: string;
  force?: boolean;
};

/** A reused workspace holds the history of one repository and base branch. */
function assertSameSource(args: { repo?: string; baseBranch?: string }, record: WorkspaceRecord): void {
  for (const field of ['repo', 'baseBranch'] as const) {
    const bound = record[field] ?? record.latestSnapshot?.[field];
    if (args[field] && bound && args[field] !== bound) {
      throw new WorkspaceError(
        'workspace_source_mismatch',
        `workspace ${record.id} belongs to ${field} "${bound}", not "${args[field]}"`,
      );
    }
  }
}

/**
 * Coordinates first-class workspace lifecycle, lease validation, repo access
 * re-checks on resume, and atomic snapshot commits backed by the patch store.
 */
export class WorkspaceService {
  readonly config: WorkspaceServiceConfig;
  private readonly workspaces: WorkspaceStore;
  private readonly patches: PatchStoreBackend;
  private readonly checkRepoAccess?: RepoAccessChecker;
  private readonly now: () => number;

  constructor(options: WorkspaceServiceOptions) {
    const defaults: WorkspaceServiceConfig = {
      idleTtlMs: DEFAULT_WORKSPACE_IDLE_TTL_DAYS * DAY_MS,
      maxLifetimeMs: DEFAULT_WORKSPACE_MAX_LIFETIME_DAYS * DAY_MS,
      tombstoneTtlMs: DEFAULT_WORKSPACE_TOMBSTONE_DAYS * DAY_MS,
      leaseTtlMs: DEFAULT_WORKSPACE_LEASE_TTL_MS,
      leaseHeartbeatMs: DEFAULT_WORKSPACE_LEASE_HEARTBEAT_MS,
      maxSnapshotBytes: DEFAULT_MAX_PATCH_BYTES,
    };
    this.config = { ...defaults, ...options.config };
    this.workspaces = options.workspaces;
    this.patches = options.patches;
    this.checkRepoAccess = options.checkRepoAccess;
    this.now = options.now ?? Date.now;
  }

  async create(args: CreateWorkspaceArgs): Promise<{ workspace: WorkspaceRecord; lease?: WorkspaceLease }> {
    return this.workspaces.create({
      owner: args.owner,
      repo: args.repo,
      baseBranch: args.baseBranch,
      idleTtlMs: this.config.idleTtlMs,
      maxLifetimeMs: this.config.maxLifetimeMs,
      ...(args.holder
        ? {
            initialLease: {
              holder: args.holder,
              leaseTtlMs: this.config.leaseTtlMs,
              sandboxQueue: args.sandboxQueue,
              worktreePath: args.worktreePath,
            },
          }
        : {}),
    });
  }

  async inspect(workspaceId: string, owner: string): Promise<WorkspaceRecord> {
    return this.workspaces.inspect(workspaceId, owner, this.config.tombstoneTtlMs);
  }

  async list(owner: string, options?: { includeTombstones?: boolean }): Promise<WorkspaceRecord[]> {
    return this.workspaces.listByOwner(owner, {
      includeTombstones: options?.includeTombstones,
      tombstoneTtlMs: this.config.tombstoneTtlMs,
    });
  }

  /**
   * Claims a lease on an existing workspace and re-verifies repository access
   * before handing the lease to the caller.
   */
  async claimLease(args: ClaimWorkspaceArgs): Promise<{ workspace: WorkspaceRecord; lease: WorkspaceLease }> {
    const record = await this.inspectActive(args.workspaceId, args.owner);
    assertSameSource(args, record);
    await this.assertRepoAllowed(args, record);
    const { leaseTtlMs, idleTtlMs, tombstoneTtlMs } = this.config;
    return this.workspaces.claimLease({ ...args, leaseTtlMs, idleTtlMs, tombstoneTtlMs });
  }

  /**
   * Verifies a parent-delegated lease handed down to a child workflow without
   * claiming a new lease (preventing `workspace_busy` self-contention).
   * When `expectedWorktreePath` / `expectedSandboxQueue` are supplied, they must
   * match the live lease binding.
   */
  async verifyLease(args: VerifyWorkspaceLeaseArgs): Promise<{ workspace: WorkspaceRecord; lease: WorkspaceLease }> {
    const verified = await this.workspaces.verifyLease({ ...args, tombstoneTtlMs: this.config.tombstoneTtlMs });
    assertSameSource(args, verified.workspace);
    await this.assertRepoAllowed(args, verified.workspace);
    return verified;
  }

  async heartbeatLease(args: HeartbeatWorkspaceArgs): Promise<WorkspaceLease> {
    const { maxLifetimeMs, idleTtlMs, tombstoneTtlMs } = this.config;
    let { leaseTtlMs } = this.config;
    if (args.leaseTtlMs !== undefined) {
      if (!Number.isFinite(args.leaseTtlMs) || args.leaseTtlMs <= 0) {
        throw new Error('leaseTtlMs must be a positive number');
      }
      leaseTtlMs = Math.min(Math.max(Math.floor(args.leaseTtlMs), leaseTtlMs), maxLifetimeMs);
    }
    return this.workspaces.heartbeatLease({ ...args, leaseTtlMs, idleTtlMs, tombstoneTtlMs });
  }

  /** Renewal by a sandbox activity. It does not know who owns the lease, so it never shortens it. */
  async keepLeaseAlive(args: ReleaseWorkspaceArgs): Promise<WorkspaceLease> {
    return this.heartbeatLease({ ...args, keepLonger: true });
  }

  /**
   * Saves a raw gzip snapshot archive in the patch store, enforcing
   * `config.maxSnapshotBytes` independently of `MAX_PATCH_BYTES` (`snapshot_too_large`).
   * Does not overwrite the workspace pointer yet; callers commit via
   * {@link commitSnapshot} or {@link saveSnapshotBlob}.
   */
  async storeSnapshotBlob(archive: Buffer, ttlMs?: number): Promise<PatchRef> {
    const limit = this.config.maxSnapshotBytes;
    if (archive.byteLength > limit) {
      throw new WorkspaceError(
        'snapshot_too_large',
        `workspace snapshot (${archive.byteLength} bytes) exceeds limit of ${limit} bytes`,
      );
    }
    if (archive.byteLength === 0) {
      throw new Error('empty workspace snapshot');
    }
    return this.patches.save(archive, {
      binary: true,
      ttlMs: ttlMs ?? this.config.maxLifetimeMs,
      maxBytes: limit,
    });
  }

  /**
   * Atomically stores a gzip snapshot archive and advances the workspace's
   * `latestSnapshot` pointer. If size validation or storage fails, the previous
   * snapshot remains intact.
   */
  async saveSnapshotBlob(args: SaveWorkspaceSnapshotBlobArgs): Promise<WorkspaceRecord> {
    const { workspaceId, owner, leaseId, repo, baseBranch } = args;
    // Verify lease first so unauthorized/expired callers cannot pollute blob storage.
    const { workspace } = await this.workspaces.verifyLease({
      workspaceId,
      owner,
      leaseId,
      tombstoneTtlMs: this.config.tombstoneTtlMs,
    });
    const remainingLifetimeMs = Math.max(1_000, workspace.hardExpiresAt - this.now());
    const patchRef = await this.storeSnapshotBlob(args.archive, remainingLifetimeMs);
    const snapshot: WorkspaceSnapshotMeta = {
      patchRef,
      kind: args.kind,
      ...(repo ? { repo } : {}),
      ...(baseBranch ? { baseBranch } : {}),
      ...(args.baseCommit ? { baseCommit: args.baseCommit } : {}),
      ...(args.opencodeSessionId ? { opencodeSessionId: args.opencodeSessionId } : {}),
      compression: 'gzip',
      createdAt: this.now(),
    };
    try {
      return await this.commitSnapshot({ workspaceId, owner, leaseId, snapshot, repo, baseBranch });
    } catch (error) {
      await this.removeBlob(patchRef.id);
      throw error;
    }
  }

  async commitSnapshot(args: CommitWorkspaceSnapshotArgs): Promise<WorkspaceRecord> {
    const { workspace, previousSnapshotId } = await this.workspaces.saveSnapshot(args);
    if (previousSnapshotId) await this.removeBlob(previousSnapshotId);
    return workspace;
  }

  async readLatestSnapshot(
    workspaceId: string,
    owner: string,
  ): Promise<{ meta: WorkspaceSnapshotMeta; archive: Buffer } | undefined> {
    const { latestSnapshot } = await this.inspectActive(workspaceId, owner);
    if (!latestSnapshot) return undefined;
    const archive = await this.patches.readVerified(latestSnapshot.patchRef, {
      maxBytes: Math.max(this.config.maxSnapshotBytes, latestSnapshot.patchRef.bytes),
    });
    return { meta: latestSnapshot, archive };
  }

  async releaseLease(args: ReleaseWorkspaceArgs): Promise<WorkspaceRecord> {
    return this.workspaces.releaseLease({ ...args, idleTtlMs: this.config.idleTtlMs });
  }

  async destroy(args: DestroyWorkspaceArgs): Promise<WorkspaceRecord> {
    const { workspace, removedSnapshotId } = await this.workspaces.destroy({
      ...args,
      tombstoneTtlMs: this.config.tombstoneTtlMs,
    });
    if (removedSnapshotId) await this.removeBlob(removedSnapshotId);
    return workspace;
  }

  async sweep(nowMs = this.now()): Promise<WorkspaceSweepResult> {
    const res = await this.workspaces.sweepWorkspaces(this.config.tombstoneTtlMs, nowMs);
    await Promise.all(res.expiredSnapshotIds.map(id => this.removeBlob(id)));
    return res;
  }

  /** A blob that cannot be removed now expires on its own later. */
  private async removeBlob(id: string): Promise<void> {
    await this.patches.remove(id).catch(() => {});
  }

  private async inspectActive(workspaceId: string, owner: string): Promise<WorkspaceRecord> {
    const record = await this.inspect(workspaceId, owner);
    if (record.status === 'expired') {
      throw new WorkspaceError('workspace_expired', `workspace ${workspaceId} has expired`);
    }
    if (record.status === 'destroyed') {
      throw new WorkspaceError('workspace_destroyed', `workspace ${workspaceId} has been destroyed`);
    }
    return record;
  }

  /** Checks the requested repository, or else the one the workspace is bound to. */
  private async assertRepoAllowed(
    args: { owner: string; repo?: string; baseBranch?: string },
    workspace: WorkspaceRecord,
  ): Promise<void> {
    const repo = args.repo ?? workspace.repo ?? workspace.latestSnapshot?.repo;
    const baseBranch = args.baseBranch ?? workspace.baseBranch ?? workspace.latestSnapshot?.baseBranch;
    if (!repo || !this.checkRepoAccess) return;
    if (!(await this.checkRepoAccess({ owner: args.owner, repo, baseBranch }))) {
      throw new WorkspaceError(
        'workspace_repo_denied',
        `repository ${repo} is not readable by this orchestrator`,
      );
    }
  }
}
