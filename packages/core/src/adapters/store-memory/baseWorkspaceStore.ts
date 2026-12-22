import { randomBytes } from 'node:crypto';
import {
  DEFAULT_TOMBSTONE_TTL_MS,
  assertValidWorkspaceId,
  claimLease,
  destroyWorkspace,
  heartbeatLease,
  isTombstonePurgeableAt,
  isWorkspaceExpiredAt,
  newWorkspace,
  releaseLease,
  saveSnapshot,
  toTombstone,
  verifyLease,
  workspaceNotFound,
  type ClaimLeaseInput,
  type DestroyWorkspaceInput,
  type HeartbeatLeaseInput,
  type NewWorkspaceInput,
  type ReleaseLeaseInput,
  type SaveSnapshotInput,
  type VerifyLeaseInput,
} from '../../domain/workspace/rules';
import type { WorkspaceLease, WorkspaceRecord } from '../../domain/workspace/types';
import type { WorkspaceStore, WorkspaceSweepResult, WorkspaceTarget } from '../../domain/ledger/ports';

/** One stored workspace while its lock is held. */
export type LockedWorkspace = {
  record: WorkspaceRecord | undefined;
  /** Clock reading taken when the operation started. */
  nowMs: number;
  /** Persists the record and returns it as stored. */
  save(record: WorkspaceRecord): Promise<WorkspaceRecord>;
  remove(): Promise<void>;
};

function randomLeaseId(): string {
  return `lease-${randomBytes(16).toString('hex')}`;
}

/**
 * Runs every single-workspace operation the same way on any backend: lock the
 * row, check the owner, expire or purge it when due, apply one domain rule, and
 * save the result. Backends only provide locking, storage, listing, and sweeping.
 */
export abstract class BaseWorkspaceStore implements WorkspaceStore {
  constructor(protected readonly now: () => number) {}

  protected abstract insert(record: WorkspaceRecord): Promise<WorkspaceRecord>;

  /**
   * Runs `fn` while holding the lock on one workspace. Writes made before `fn`
   * throws a `WorkspaceError` are kept, so an expiry found on the way is recorded.
   */
  protected abstract withLock<T>(workspaceId: string, fn: (row: LockedWorkspace) => Promise<T>): Promise<T>;

  abstract listByOwner(
    owner: string,
    options?: { includeTombstones?: boolean; tombstoneTtlMs?: number },
  ): Promise<WorkspaceRecord[]>;

  abstract sweepWorkspaces(tombstoneTtlMs: number, nowMs?: number): Promise<WorkspaceSweepResult>;

  async sweepExpired(nowMs = this.now()): Promise<number> {
    const { expired, purgedTombstones } = await this.sweepWorkspaces(DEFAULT_TOMBSTONE_TTL_MS, nowMs);
    return expired + purgedTombstones;
  }

  async create(input: NewWorkspaceInput): Promise<{ workspace: WorkspaceRecord; lease?: WorkspaceLease }> {
    const ids = { workspaceId: `ws-${randomBytes(16).toString('hex')}`, leaseId: randomLeaseId() };
    const workspace = await this.insert(newWorkspace(input, ids, this.now()));
    return { workspace, ...(workspace.lease ? { lease: { ...workspace.lease } } : {}) };
  }

  async inspect(
    workspaceId: string,
    owner: string,
    tombstoneTtlMs = DEFAULT_TOMBSTONE_TTL_MS,
  ): Promise<WorkspaceRecord> {
    const { after } = await this.apply({ workspaceId, owner, tombstoneTtlMs }, record => record);
    return after;
  }

  async claimLease(input: WorkspaceTarget & ClaimLeaseInput & { tombstoneTtlMs: number }) {
    const { after } = await this.apply(input, (record, nowMs) => claimLease(record, input, randomLeaseId(), nowMs));
    return { workspace: after, lease: { ...after.lease! } };
  }

  async verifyLease(input: WorkspaceTarget & VerifyLeaseInput & { tombstoneTtlMs: number }) {
    const { after } = await this.apply(input, (record, nowMs) => verifyLease(record, input, nowMs));
    return { workspace: after, lease: { ...after.lease! } };
  }

  async heartbeatLease(
    input: WorkspaceTarget & HeartbeatLeaseInput & { tombstoneTtlMs: number },
  ): Promise<WorkspaceLease> {
    const { after } = await this.apply(input, (record, nowMs) => heartbeatLease(record, input, nowMs));
    return { ...after.lease! };
  }

  async saveSnapshot(input: WorkspaceTarget & SaveSnapshotInput) {
    const { before, after } = await this.apply(input, (record, nowMs) => saveSnapshot(record, input, nowMs));
    const previousSnapshotId = before.latestSnapshot?.patchRef.id;
    const replaced = previousSnapshotId && previousSnapshotId !== input.snapshot.patchRef.id;
    return { workspace: after, ...(replaced ? { previousSnapshotId } : {}) };
  }

  async releaseLease(input: WorkspaceTarget & ReleaseLeaseInput): Promise<WorkspaceRecord> {
    const { after } = await this.apply(input, (record, nowMs) => releaseLease(record, input, nowMs));
    return after;
  }

  async destroy(input: WorkspaceTarget & DestroyWorkspaceInput) {
    const { before, after } = await this.apply(input, (record, nowMs) => destroyWorkspace(record, input, nowMs));
    const removedSnapshotId = before.latestSnapshot?.patchRef.id;
    return { workspace: after, ...(removedSnapshotId ? { removedSnapshotId } : {}) };
  }

  /**
   * Applies `rule` to the owner's workspace. A rule that returns the record it
   * was given writes nothing. Another owner's workspace, a missing one, and a
   * purged tombstone all report `workspace_not_found`, so ids cannot be probed.
   */
  private async apply(
    target: WorkspaceTarget & { tombstoneTtlMs?: number },
    rule: (record: WorkspaceRecord, nowMs: number) => WorkspaceRecord,
  ): Promise<{ before: WorkspaceRecord; after: WorkspaceRecord }> {
    const { workspaceId, owner, tombstoneTtlMs = DEFAULT_TOMBSTONE_TTL_MS } = target;
    assertValidWorkspaceId(workspaceId);
    return this.withLock(workspaceId, async ({ record, nowMs, save, remove }) => {
      if (!record || record.owner !== owner) throw workspaceNotFound(workspaceId);
      let before = record;
      if (isWorkspaceExpiredAt(record, nowMs)) {
        before = await save(toTombstone(record, 'expired', tombstoneTtlMs, nowMs));
      } else if (isTombstonePurgeableAt(record, nowMs)) {
        await remove();
        throw workspaceNotFound(workspaceId);
      }
      const next = rule(before, nowMs);
      return { before, after: next === before ? before : await save(next) };
    });
  }
}
