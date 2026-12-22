import {
  DEFAULT_WORKSPACE_TOMBSTONE_DAYS,
  WorkspaceError,
  isWorkspaceId,
  type WorkspaceLease,
  type WorkspaceRecord,
  type WorkspaceSnapshotMeta,
} from './types';

export const DEFAULT_TOMBSTONE_TTL_MS = DEFAULT_WORKSPACE_TOMBSTONE_DAYS * 24 * 3600_000;

/** Sandbox location a lease may be bound to. */
export type LeaseBinding = {
  sandboxQueue?: string;
  worktreePath?: string;
};

export type NewLeaseInput = LeaseBinding & {
  holder: string;
  leaseTtlMs: number;
};

export type NewWorkspaceInput = {
  owner: string;
  repo?: string;
  baseBranch?: string;
  idleTtlMs: number;
  maxLifetimeMs: number;
  /** When set, atomically creates the workspace with an active lease for this holder. */
  initialLease?: NewLeaseInput;
};

export type ClaimLeaseInput = NewLeaseInput & { idleTtlMs: number };

export type VerifyLeaseInput = {
  leaseId: string;
  /** When set, verifies that the active lease is bound to this exact worktree path. */
  expectedWorktreePath?: string;
  /** When set, verifies that the active lease is bound to this exact sandbox queue. */
  expectedSandboxQueue?: string;
};

export type HeartbeatLeaseInput = LeaseBinding & {
  leaseId: string;
  leaseTtlMs: number;
  idleTtlMs: number;
  /** Never brings the expiry forward. For everyone but the run that owns the lease. */
  keepLonger?: boolean;
};

export type SaveSnapshotInput = {
  leaseId: string;
  snapshot: WorkspaceSnapshotMeta;
  repo?: string;
  baseBranch?: string;
};

export type ReleaseLeaseInput = { leaseId: string; idleTtlMs: number };

export type DestroyWorkspaceInput = { tombstoneTtlMs: number; force?: boolean };

/** Deep copy, so callers can never mutate a stored record. */
export function copyWorkspace(record: WorkspaceRecord): WorkspaceRecord {
  const { lease, latestSnapshot } = record;
  return {
    ...record,
    lease: lease && { ...lease },
    latestSnapshot: latestSnapshot && { ...latestSnapshot, patchRef: { ...latestSnapshot.patchRef } },
  };
}

export function workspaceNotFound(workspaceId: string): WorkspaceError {
  return new WorkspaceError('workspace_not_found', `workspace ${workspaceId} not found`);
}

export function assertValidWorkspaceId(workspaceId: string): void {
  if (!isWorkspaceId(workspaceId)) throw workspaceNotFound(workspaceId);
}

function hasLiveLease(record: WorkspaceRecord, nowMs: number): boolean {
  return record.lease !== null && record.lease.expiresAt > nowMs;
}

export function isWorkspaceExpiredAt(record: WorkspaceRecord, nowMs: number): boolean {
  if (record.status !== 'active') return false;
  if (nowMs >= record.hardExpiresAt) return true;
  return !hasLiveLease(record, nowMs) && nowMs >= record.idleExpiresAt;
}

export function isTombstonePurgeableAt(record: WorkspaceRecord, nowMs: number): boolean {
  return record.status !== 'active' && record.tombstoneUntil !== undefined && record.tombstoneUntil <= nowMs;
}

/** Ends a workspace: drops its lease and snapshot, and keeps a tombstone for `tombstoneTtlMs`. */
export function toTombstone(
  record: WorkspaceRecord,
  status: 'expired' | 'destroyed',
  tombstoneTtlMs: number,
  nowMs: number,
): WorkspaceRecord {
  return {
    ...record,
    status,
    lease: null,
    latestSnapshot: null,
    updatedAt: nowMs,
    tombstoneUntil: nowMs + tombstoneTtlMs,
  };
}

function assertActive(record: WorkspaceRecord): void {
  if (record.status === 'expired') {
    throw new WorkspaceError('workspace_expired', `workspace ${record.id} has expired`);
  }
  if (record.status === 'destroyed') {
    throw new WorkspaceError('workspace_destroyed', `workspace ${record.id} has been destroyed`);
  }
}

/** Returns the active lease `leaseId` of an active workspace, or throws. */
function requireHeldLease(record: WorkspaceRecord, leaseId: string, nowMs: number): WorkspaceLease {
  assertActive(record);
  if (!record.lease || record.lease.leaseId !== leaseId || record.lease.expiresAt <= nowMs) {
    throw new WorkspaceError(
      'workspace_lease_lost',
      `lease ${leaseId} on workspace ${record.id} is missing or expired`,
    );
  }
  return record.lease;
}

/** `ttlMs` from now, but never past the workspace's hard lifetime. */
function cappedExpiry(nowMs: number, ttlMs: number, hardExpiresAt: number): number {
  return Math.min(nowMs + ttlMs, hardExpiresAt);
}

function grantLease(
  leaseId: string,
  input: NewLeaseInput,
  hardExpiresAt: number,
  nowMs: number,
  current?: WorkspaceLease,
): WorkspaceLease {
  return {
    ...(current ?? { leaseId, holder: input.holder }),
    expiresAt: cappedExpiry(nowMs, input.leaseTtlMs, hardExpiresAt),
    heartbeatAt: nowMs,
    ...(input.sandboxQueue ? { sandboxQueue: input.sandboxQueue } : {}),
    ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
  };
}

/** Applies a lease change and slides the idle expiry. */
function withLease(
  record: WorkspaceRecord,
  lease: WorkspaceLease | null,
  idleTtlMs: number,
  nowMs: number,
): WorkspaceRecord {
  return {
    ...record,
    lease,
    lastActivityAt: nowMs,
    updatedAt: nowMs,
    idleExpiresAt: cappedExpiry(nowMs, idleTtlMs, record.hardExpiresAt),
  };
}

export function newWorkspace(
  input: NewWorkspaceInput,
  ids: { workspaceId: string; leaseId: string },
  nowMs: number,
): WorkspaceRecord {
  const owner = input.owner.trim();
  if (!owner) throw new WorkspaceError('workspace_not_found', 'workspace owner is required');
  const hardExpiresAt = nowMs + input.maxLifetimeMs;
  return {
    id: ids.workspaceId,
    owner,
    status: 'active',
    ...(input.repo ? { repo: input.repo } : {}),
    ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
    createdAt: nowMs,
    updatedAt: nowMs,
    lastActivityAt: nowMs,
    idleExpiresAt: cappedExpiry(nowMs, input.idleTtlMs, hardExpiresAt),
    hardExpiresAt,
    lease: input.initialLease ? grantLease(ids.leaseId, input.initialLease, hardExpiresAt, nowMs) : null,
    latestSnapshot: null,
  };
}

/** Claims a free workspace. The current holder may claim again and keeps its lease id. */
export function claimLease(
  record: WorkspaceRecord,
  input: ClaimLeaseInput,
  newLeaseId: string,
  nowMs: number,
): WorkspaceRecord {
  assertActive(record);
  const current = hasLiveLease(record, nowMs) ? record.lease! : undefined;
  if (current && current.holder !== input.holder) {
    throw new WorkspaceError(
      'workspace_busy',
      `workspace ${record.id} is currently leased by another execution`,
    );
  }
  const lease = grantLease(newLeaseId, input, record.hardExpiresAt, nowMs, current);
  return withLease(record, lease, input.idleTtlMs, nowMs);
}

/** Checks a lease handed down by a parent run. Never changes the record. */
export function verifyLease(record: WorkspaceRecord, input: VerifyLeaseInput, nowMs: number): WorkspaceRecord {
  const lease = requireHeldLease(record, input.leaseId, nowMs);
  if (input.expectedWorktreePath !== undefined && lease.worktreePath !== input.expectedWorktreePath) {
    throw new WorkspaceError(
      'workspace_lease_lost',
      `worktree path does not match active lease binding on workspace ${record.id}`,
    );
  }
  if (input.expectedSandboxQueue !== undefined && lease.sandboxQueue !== input.expectedSandboxQueue) {
    throw new WorkspaceError(
      'workspace_lease_lost',
      `sandbox queue does not match active lease binding on workspace ${record.id}`,
    );
  }
  return record;
}

export function heartbeatLease(
  record: WorkspaceRecord,
  input: HeartbeatLeaseInput,
  nowMs: number,
): WorkspaceRecord {
  const held = requireHeldLease(record, input.leaseId, nowMs);
  const expiresAt = cappedExpiry(nowMs, input.leaseTtlMs, record.hardExpiresAt);
  const lease: WorkspaceLease = {
    ...held,
    expiresAt: input.keepLonger ? Math.max(held.expiresAt, expiresAt) : expiresAt,
    heartbeatAt: nowMs,
    ...(input.sandboxQueue !== undefined ? { sandboxQueue: input.sandboxQueue } : {}),
    ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
  };
  return withLease(record, lease, input.idleTtlMs, nowMs);
}

/** Records the chain-end snapshot. Counts as activity but does not slide the idle expiry. */
export function saveSnapshot(record: WorkspaceRecord, input: SaveSnapshotInput, nowMs: number): WorkspaceRecord {
  requireHeldLease(record, input.leaseId, nowMs);
  return {
    ...record,
    latestSnapshot: input.snapshot,
    ...(input.repo !== undefined ? { repo: input.repo } : {}),
    ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
    lastActivityAt: nowMs,
    updatedAt: nowMs,
  };
}

/** Releasing an already released lease, or one that has expired, is allowed. */
export function releaseLease(record: WorkspaceRecord, input: ReleaseLeaseInput, nowMs: number): WorkspaceRecord {
  if (!record.lease) return record;
  if (record.lease.leaseId !== input.leaseId && hasLiveLease(record, nowMs)) {
    throw new WorkspaceError(
      'workspace_lease_lost',
      `lease ${input.leaseId} does not match current lease on workspace ${record.id}`,
    );
  }
  const released = withLease(record, null, input.idleTtlMs, nowMs);
  return record.status === 'active' ? released : { ...released, idleExpiresAt: record.idleExpiresAt };
}

export function destroyWorkspace(
  record: WorkspaceRecord,
  input: DestroyWorkspaceInput,
  nowMs: number,
): WorkspaceRecord {
  if (record.status === 'destroyed') return record;
  if (record.status === 'active' && hasLiveLease(record, nowMs) && !input.force) {
    throw new WorkspaceError(
      'workspace_busy',
      `workspace ${record.id} is currently in use and cannot be destroyed`,
    );
  }
  return toTombstone(record, 'destroyed', input.tombstoneTtlMs, nowMs);
}
