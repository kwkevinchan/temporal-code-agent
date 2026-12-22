import { DEFAULT_MAX_PATCH_BYTES, type PatchRef } from '../domain/shared/constants';
import { parseSnapshotMaxBytes } from '../adapters/env-config/configEntry';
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
} from '../domain/workspace/types';
import { isReadable, repoAccessEnabled } from './repoAccess';
import type { PatchStoreBackend, WorkspaceStore, WorkspaceSweepResult } from '../domain/ledger/ports';

export * from '../domain/workspace/types';

const DAY_MS = 24 * 3600_000;

export type WorkspaceServiceConfig = {
  idleTtlMs: number;
  maxLifetimeMs: number;
  tombstoneTtlMs: number;
  leaseTtlMs: number;
  leaseHeartbeatMs: number;
  maxSnapshotBytes: number;
};

function parsePositiveInt(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return parsed;
}

/**
 * Loads workspace lifecycle, lease, and snapshot limits from environment variables.
 */
export function parseWorkspaceConfig(env: NodeJS.ProcessEnv = process.env): WorkspaceServiceConfig {
  const idleDays = parsePositiveInt(env.WORKSPACE_IDLE_TTL_DAYS, 'WORKSPACE_IDLE_TTL_DAYS', DEFAULT_WORKSPACE_IDLE_TTL_DAYS);
  const maxLifetimeDays = parsePositiveInt(
    env.WORKSPACE_MAX_LIFETIME_DAYS,
    'WORKSPACE_MAX_LIFETIME_DAYS',
    DEFAULT_WORKSPACE_MAX_LIFETIME_DAYS,
  );
  const tombstoneDays = parsePositiveInt(
    env.WORKSPACE_TOMBSTONE_DAYS,
    'WORKSPACE_TOMBSTONE_DAYS',
    DEFAULT_WORKSPACE_TOMBSTONE_DAYS,
  );
  const leaseTtlMs = parsePositiveInt(
    env.WORKSPACE_LEASE_TTL_MS,
    'WORKSPACE_LEASE_TTL_MS',
    DEFAULT_WORKSPACE_LEASE_TTL_MS,
  );
  const leaseHeartbeatMs = parsePositiveInt(
    env.WORKSPACE_LEASE_HEARTBEAT_MS,
    'WORKSPACE_LEASE_HEARTBEAT_MS',
    DEFAULT_WORKSPACE_LEASE_HEARTBEAT_MS,
  );
  if (leaseHeartbeatMs >= leaseTtlMs) {
    throw new Error(
      `WORKSPACE_LEASE_HEARTBEAT_MS (${leaseHeartbeatMs}) must be smaller than WORKSPACE_LEASE_TTL_MS (${leaseTtlMs})`,
    );
  }
  const maxSnapshotBytes = parseSnapshotMaxBytes(env);
  return {
    idleTtlMs: idleDays * DAY_MS,
    maxLifetimeMs: maxLifetimeDays * DAY_MS,
    tombstoneTtlMs: tombstoneDays * DAY_MS,
    leaseTtlMs,
    leaseHeartbeatMs,
    maxSnapshotBytes,
  };
}

export type RepoAccessChecker = (args: {
  owner: string;
  repo: string;
  baseBranch?: string;
}) => boolean | Promise<boolean>;

export type WorkspaceServiceOptions = {
  workspaces: WorkspaceStore;
  patches: PatchStoreBackend;
  config?: Partial<WorkspaceServiceConfig>;
  /**
   * Re-checks repository permission whenever an existing workspace bound to a
   * repo is resumed. Defaults to checking orchestrator readability (`isReadable`)
   * only when a custom checker is not supplied and the repo is bound.
   */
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

export type VerifyWorkspaceLeaseArgs = {
  workspaceId: string;
  owner: string;
  leaseId: string;
  repo?: string;
  baseBranch?: string;
  expectedWorktreePath?: string;
  expectedSandboxQueue?: string;
};

export type HeartbeatWorkspaceArgs = {
  workspaceId: string;
  owner: string;
  leaseId: string;
  sandboxQueue?: string;
  worktreePath?: string;
  /**
   * Optional override for the renewed lease TTL in milliseconds (used to cover
   * long human/reauth/approval waits in a single heartbeat without bloating
   * workflow history). Clamped between `config.leaseTtlMs` and `config.maxLifetimeMs`.
   */
  leaseTtlMs?: number;
};

export type SaveWorkspaceSnapshotBlobArgs = {
  workspaceId: string;
  owner: string;
  leaseId: string;
  archive: Buffer;
  kind: WorkspaceSnapshotKind;
  repo?: string;
  baseBranch?: string;
  baseCommit?: string;
  opencodeSessionId?: string;
};

export type CommitWorkspaceSnapshotArgs = {
  workspaceId: string;
  owner: string;
  leaseId: string;
  snapshot: WorkspaceSnapshotMeta;
  repo?: string;
  baseBranch?: string;
};

export type ReleaseWorkspaceArgs = {
  workspaceId: string;
  owner: string;
  leaseId: string;
};

export type DestroyWorkspaceArgs = {
  workspaceId: string;
  owner: string;
  force?: boolean;
};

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
    const existing = await this.workspaces.inspect(args.workspaceId, args.owner, this.config.tombstoneTtlMs);
    if (existing.status === 'expired') {
      throw new WorkspaceError('workspace_expired', `workspace ${args.workspaceId} has expired`);
    }
    if (existing.status === 'destroyed') {
      throw new WorkspaceError('workspace_destroyed', `workspace ${args.workspaceId} has been destroyed`);
    }
    const repoToCheck = args.repo ?? existing.repo ?? existing.latestSnapshot?.repo;
    const branchToCheck = args.baseBranch ?? existing.baseBranch ?? existing.latestSnapshot?.baseBranch;
    if (repoToCheck) {
      await this.assertRepoAllowed(args.owner, repoToCheck, branchToCheck);
    }
    return this.workspaces.claimLease({
      workspaceId: args.workspaceId,
      owner: args.owner,
      holder: args.holder,
      leaseTtlMs: this.config.leaseTtlMs,
      idleTtlMs: this.config.idleTtlMs,
      tombstoneTtlMs: this.config.tombstoneTtlMs,
      sandboxQueue: args.sandboxQueue,
      worktreePath: args.worktreePath,
    });
  }

  /**
   * Verifies a parent-delegated lease handed down to a child workflow without
   * claiming a new lease (preventing `workspace_busy` self-contention).
   * When `expectedWorktreePath` / `expectedSandboxQueue` are supplied, they must
   * match the live lease binding.
   */
  async verifyLease(args: VerifyWorkspaceLeaseArgs): Promise<{ workspace: WorkspaceRecord; lease: WorkspaceLease }> {
    const verified = await this.workspaces.verifyLease({
      workspaceId: args.workspaceId,
      owner: args.owner,
      leaseId: args.leaseId,
      tombstoneTtlMs: this.config.tombstoneTtlMs,
      ...(args.expectedWorktreePath !== undefined ? { expectedWorktreePath: args.expectedWorktreePath } : {}),
      ...(args.expectedSandboxQueue !== undefined ? { expectedSandboxQueue: args.expectedSandboxQueue } : {}),
    });
    const repoToCheck = args.repo ?? verified.workspace.repo ?? verified.workspace.latestSnapshot?.repo;
    const branchToCheck = args.baseBranch ?? verified.workspace.baseBranch ?? verified.workspace.latestSnapshot?.baseBranch;
    if (repoToCheck) {
      await this.assertRepoAllowed(args.owner, repoToCheck, branchToCheck);
    }
    return verified;
  }

  async heartbeatLease(args: HeartbeatWorkspaceArgs): Promise<WorkspaceLease> {
    let leaseTtlMs = this.config.leaseTtlMs;
    if (args.leaseTtlMs !== undefined) {
      if (!Number.isFinite(args.leaseTtlMs) || args.leaseTtlMs <= 0) {
        throw new Error('leaseTtlMs must be a positive number');
      }
      leaseTtlMs = Math.min(Math.max(Math.floor(args.leaseTtlMs), this.config.leaseTtlMs), this.config.maxLifetimeMs);
    }
    return this.workspaces.heartbeatLease({
      workspaceId: args.workspaceId,
      owner: args.owner,
      leaseId: args.leaseId,
      leaseTtlMs,
      idleTtlMs: this.config.idleTtlMs,
      tombstoneTtlMs: this.config.tombstoneTtlMs,
      sandboxQueue: args.sandboxQueue,
      worktreePath: args.worktreePath,
    });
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
    // Verify lease first so unauthorized/expired callers cannot pollute blob storage.
    const { workspace } = await this.workspaces.verifyLease({
      workspaceId: args.workspaceId,
      owner: args.owner,
      leaseId: args.leaseId,
      tombstoneTtlMs: this.config.tombstoneTtlMs,
    });
    const remainingLifetimeMs = Math.max(1_000, workspace.hardExpiresAt - this.now());
    const patchRef = await this.storeSnapshotBlob(args.archive, remainingLifetimeMs);
    const snapshot: WorkspaceSnapshotMeta = {
      patchRef,
      kind: args.kind,
      ...(args.repo ? { repo: args.repo } : {}),
      ...(args.baseBranch ? { baseBranch: args.baseBranch } : {}),
      ...(args.baseCommit ? { baseCommit: args.baseCommit } : {}),
      ...(args.opencodeSessionId ? { opencodeSessionId: args.opencodeSessionId } : {}),
      compression: 'gzip',
      createdAt: this.now(),
    };
    try {
      return await this.commitSnapshot({
        workspaceId: args.workspaceId,
        owner: args.owner,
        leaseId: args.leaseId,
        snapshot,
        repo: args.repo,
        baseBranch: args.baseBranch,
      });
    } catch (error) {
      await this.patches.remove(patchRef.id).catch(() => {});
      throw error;
    }
  }

  async commitSnapshot(args: CommitWorkspaceSnapshotArgs): Promise<WorkspaceRecord> {
    const { workspace, previousSnapshotId } = await this.workspaces.saveSnapshot({
      workspaceId: args.workspaceId,
      owner: args.owner,
      leaseId: args.leaseId,
      snapshot: args.snapshot,
      repo: args.repo,
      baseBranch: args.baseBranch,
    });
    if (previousSnapshotId) {
      await this.patches.remove(previousSnapshotId).catch(() => {});
    }
    return workspace;
  }

  async readLatestSnapshot(
    workspaceId: string,
    owner: string,
  ): Promise<{ meta: WorkspaceSnapshotMeta; archive: Buffer } | undefined> {
    const record = await this.workspaces.inspect(workspaceId, owner, this.config.tombstoneTtlMs);
    if (record.status === 'expired') {
      throw new WorkspaceError('workspace_expired', `workspace ${workspaceId} has expired`);
    }
    if (record.status === 'destroyed') {
      throw new WorkspaceError('workspace_destroyed', `workspace ${workspaceId} has been destroyed`);
    }
    if (!record.latestSnapshot) return undefined;
    const archive = await this.patches.readVerified(record.latestSnapshot.patchRef, {
      maxBytes: Math.max(this.config.maxSnapshotBytes, record.latestSnapshot.patchRef.bytes),
    });
    return { meta: record.latestSnapshot, archive };
  }

  async releaseLease(args: ReleaseWorkspaceArgs): Promise<WorkspaceRecord> {
    return this.workspaces.releaseLease({
      workspaceId: args.workspaceId,
      owner: args.owner,
      leaseId: args.leaseId,
      idleTtlMs: this.config.idleTtlMs,
    });
  }

  async destroy(args: DestroyWorkspaceArgs): Promise<WorkspaceRecord> {
    const { workspace, removedSnapshotId } = await this.workspaces.destroy({
      workspaceId: args.workspaceId,
      owner: args.owner,
      tombstoneTtlMs: this.config.tombstoneTtlMs,
      force: args.force,
    });
    if (removedSnapshotId) {
      await this.patches.remove(removedSnapshotId).catch(() => {});
    }
    return workspace;
  }

  async sweep(nowMs = this.now()): Promise<WorkspaceSweepResult> {
    const res = await this.workspaces.sweepWorkspaces(this.config.tombstoneTtlMs, nowMs);
    await Promise.all(res.expiredSnapshotIds.map(id => this.patches.remove(id).catch(() => {})));
    return res;
  }

  private async assertRepoAllowed(owner: string, repo: string, baseBranch?: string): Promise<void> {
    if (this.checkRepoAccess) {
      const allowed = await this.checkRepoAccess({ owner, repo, baseBranch });
      if (!allowed) {
        throw new WorkspaceError(
          'workspace_repo_denied',
          `owner ${owner} no longer has access to repository ${repo}`,
        );
      }
      return;
    }
    // When no custom checker is injected and repository access enforcement is enabled, re-check readability.
    if (repoAccessEnabled() && !isReadable(repo)) {
      throw new WorkspaceError(
        'workspace_repo_denied',
        `repository ${repo} is not readable by this orchestrator`,
      );
    }
  }
}
