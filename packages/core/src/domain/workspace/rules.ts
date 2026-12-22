import {
  DEFAULT_WORKSPACE_TOMBSTONE_DAYS,
  WorkspaceError,
  isWorkspaceId,
  type WorkspaceLease,
  type WorkspaceRecord,
  type WorkspaceSnapshotMeta,
} from './types';

export const DEFAULT_TOMBSTONE_TTL_MS = DEFAULT_WORKSPACE_TOMBSTONE_DAYS * 24 * 3600_000;

export function copySnapshot(snap: WorkspaceSnapshotMeta | null): WorkspaceSnapshotMeta | null {
  if (!snap) return null;
  return { ...snap, patchRef: { ...snap.patchRef } };
}

export function copyLease(lease: WorkspaceLease | null): WorkspaceLease | null {
  return lease ? { ...lease } : null;
}

export function copyWorkspace(record: WorkspaceRecord): WorkspaceRecord {
  return {
    ...record,
    lease: copyLease(record.lease),
    latestSnapshot: copySnapshot(record.latestSnapshot),
  };
}

export function assertValidWorkspaceId(workspaceId: string): void {
  if (!isWorkspaceId(workspaceId)) {
    throw new WorkspaceError('workspace_not_found', `workspace ${workspaceId} not found`);
  }
}

export function isWorkspaceExpiredAt(record: WorkspaceRecord, nowMs: number): boolean {
  if (record.status !== 'active') return false;
  if (nowMs >= record.hardExpiresAt) return true;
  const hasLiveLease = record.lease !== null && record.lease.expiresAt > nowMs;
  return !hasLiveLease && nowMs >= record.idleExpiresAt;
}

export function isTombstonePurgeableAt(record: WorkspaceRecord, nowMs: number): boolean {
  return record.status !== 'active' && record.tombstoneUntil !== undefined && record.tombstoneUntil <= nowMs;
}

export function expireWorkspaceRecord(
  record: WorkspaceRecord,
  nowMs: number,
  tombstoneTtlMs: number,
): WorkspaceRecord {
  return {
    ...record,
    status: 'expired',
    lease: null,
    latestSnapshot: null,
    updatedAt: nowMs,
    tombstoneUntil: nowMs + tombstoneTtlMs,
  };
}

/**
 * Enforces owner isolation and resolves lazy expiry / tombstone purge.
 * Cross-owner or missing lookups always throw `workspace_not_found` so callers
 * cannot probe other users' workspace ids.
 */
export function resolveActiveOrTombstone(
  record: WorkspaceRecord | undefined,
  workspaceId: string,
  owner: string,
  nowMs: number,
  tombstoneTtlMs: number,
): { status: 'purge' } | { status: 'ok'; record: WorkspaceRecord; transitioned: boolean } {
  if (!record || record.owner !== owner) {
    throw new WorkspaceError('workspace_not_found', `workspace ${workspaceId} not found`);
  }
  if (record.status === 'active' && isWorkspaceExpiredAt(record, nowMs)) {
    return {
      status: 'ok',
      record: expireWorkspaceRecord(record, nowMs, tombstoneTtlMs),
      transitioned: true,
    };
  }
  if (isTombstonePurgeableAt(record, nowMs)) {
    return { status: 'purge' };
  }
  return { status: 'ok', record, transitioned: false };
}

export function assertWorkspaceActive(record: WorkspaceRecord): void {
  if (record.status === 'expired') {
    throw new WorkspaceError('workspace_expired', `workspace ${record.id} has expired`);
  }
  if (record.status === 'destroyed') {
    throw new WorkspaceError('workspace_destroyed', `workspace ${record.id} has been destroyed`);
  }
}

function assertLeaseHeld(record: WorkspaceRecord, leaseId: string, nowMs: number): WorkspaceLease {
  if (!record.lease || record.lease.leaseId !== leaseId || record.lease.expiresAt <= nowMs) {
    throw new WorkspaceError(
      'workspace_lease_lost',
      `lease ${leaseId} on workspace ${record.id} is missing or expired`,
    );
  }
  return record.lease;
}

export type NewWorkspaceInput = {
  id: string;
  owner: string;
  repo?: string;
  baseBranch?: string;
  idleTtlMs: number;
  maxLifetimeMs: number;
  initialLease?: {
    leaseId: string;
    holder: string;
    leaseTtlMs: number;
    sandboxQueue?: string;
    worktreePath?: string;
  };
  nowMs: number;
};

export function buildNewWorkspaceRecord(
  input: NewWorkspaceInput,
): { workspace: WorkspaceRecord; lease?: WorkspaceLease } {
  const owner = input.owner.trim();
  if (!owner) {
    throw new WorkspaceError('workspace_not_found', 'workspace owner is required');
  }
  const hardExpiresAt = input.nowMs + input.maxLifetimeMs;
  const idleExpiresAt = Math.min(input.nowMs + input.idleTtlMs, hardExpiresAt);
  const lease: WorkspaceLease | null = input.initialLease
    ? {
        leaseId: input.initialLease.leaseId,
        holder: input.initialLease.holder,
        expiresAt: Math.min(input.nowMs + input.initialLease.leaseTtlMs, hardExpiresAt),
        heartbeatAt: input.nowMs,
        ...(input.initialLease.sandboxQueue ? { sandboxQueue: input.initialLease.sandboxQueue } : {}),
        ...(input.initialLease.worktreePath ? { worktreePath: input.initialLease.worktreePath } : {}),
      }
    : null;

  const workspace: WorkspaceRecord = {
    id: input.id,
    owner,
    status: 'active',
    ...(input.repo ? { repo: input.repo } : {}),
    ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
    createdAt: input.nowMs,
    updatedAt: input.nowMs,
    lastActivityAt: input.nowMs,
    idleExpiresAt,
    hardExpiresAt,
    lease,
    latestSnapshot: null,
  };
  return {
    workspace,
    ...(lease ? { lease: { ...lease } } : {}),
  };
}

export function transitionClaimLease(
  record: WorkspaceRecord,
  input: {
    holder: string;
    leaseId: string;
    leaseTtlMs: number;
    idleTtlMs: number;
    sandboxQueue?: string;
    worktreePath?: string;
    nowMs: number;
  },
): { workspace: WorkspaceRecord; lease: WorkspaceLease } {
  assertWorkspaceActive(record);
  const current = record.lease;
  let nextLease: WorkspaceLease;

  if (current && current.expiresAt > input.nowMs) {
    if (current.holder !== input.holder) {
      throw new WorkspaceError(
        'workspace_busy',
        `workspace ${record.id} is currently leased by another execution`,
      );
    }
    // Idempotent retry by the same holder: extend existing lease.
    nextLease = {
      ...current,
      expiresAt: Math.min(input.nowMs + input.leaseTtlMs, record.hardExpiresAt),
      heartbeatAt: input.nowMs,
      ...(input.sandboxQueue ? { sandboxQueue: input.sandboxQueue } : {}),
      ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
    };
  } else {
    nextLease = {
      leaseId: input.leaseId,
      holder: input.holder,
      expiresAt: Math.min(input.nowMs + input.leaseTtlMs, record.hardExpiresAt),
      heartbeatAt: input.nowMs,
      ...(input.sandboxQueue ? { sandboxQueue: input.sandboxQueue } : {}),
      ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
    };
  }

  const workspace: WorkspaceRecord = {
    ...record,
    lease: nextLease,
    lastActivityAt: input.nowMs,
    updatedAt: input.nowMs,
    idleExpiresAt: Math.min(input.nowMs + input.idleTtlMs, record.hardExpiresAt),
  };
  return { workspace, lease: { ...nextLease } };
}

export function transitionVerifyLease(
  record: WorkspaceRecord,
  input: {
    leaseId: string;
    expectedWorktreePath?: string;
    expectedSandboxQueue?: string;
    nowMs: number;
  },
): { workspace: WorkspaceRecord; lease: WorkspaceLease } {
  assertWorkspaceActive(record);
  const lease = assertLeaseHeld(record, input.leaseId, input.nowMs);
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
  return { workspace: copyWorkspace(record), lease: { ...lease } };
}

export function transitionHeartbeatLease(
  record: WorkspaceRecord,
  input: {
    leaseId: string;
    leaseTtlMs: number;
    idleTtlMs: number;
    sandboxQueue?: string;
    worktreePath?: string;
    nowMs: number;
  },
): { workspace: WorkspaceRecord; lease: WorkspaceLease } {
  assertWorkspaceActive(record);
  const current = assertLeaseHeld(record, input.leaseId, input.nowMs);
  const nextLease: WorkspaceLease = {
    ...current,
    expiresAt: Math.min(input.nowMs + input.leaseTtlMs, record.hardExpiresAt),
    heartbeatAt: input.nowMs,
    ...(input.sandboxQueue !== undefined ? { sandboxQueue: input.sandboxQueue } : {}),
    ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
  };
  const workspace: WorkspaceRecord = {
    ...record,
    lease: nextLease,
    lastActivityAt: input.nowMs,
    updatedAt: input.nowMs,
    idleExpiresAt: Math.min(input.nowMs + input.idleTtlMs, record.hardExpiresAt),
  };
  return { workspace, lease: { ...nextLease } };
}

export function transitionSaveSnapshot(
  record: WorkspaceRecord,
  input: {
    leaseId: string;
    snapshot: WorkspaceSnapshotMeta;
    repo?: string;
    baseBranch?: string;
    nowMs: number;
  },
): { workspace: WorkspaceRecord; previousSnapshotId?: string } {
  assertWorkspaceActive(record);
  assertLeaseHeld(record, input.leaseId, input.nowMs);
  const previousSnapshotId = record.latestSnapshot?.patchRef.id;
  const workspace: WorkspaceRecord = {
    ...record,
    latestSnapshot: copySnapshot(input.snapshot),
    ...(input.repo !== undefined ? { repo: input.repo } : {}),
    ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
    lastActivityAt: input.nowMs,
    updatedAt: input.nowMs,
  };
  return {
    workspace,
    ...(previousSnapshotId && previousSnapshotId !== input.snapshot.patchRef.id
      ? { previousSnapshotId }
      : {}),
  };
}

export function transitionReleaseLease(
  record: WorkspaceRecord,
  input: { leaseId: string; idleTtlMs: number; nowMs: number },
): { workspace: WorkspaceRecord; changed: boolean } {
  if (!record.lease) {
    return { workspace: copyWorkspace(record), changed: false };
  }
  if (record.lease.leaseId !== input.leaseId && record.lease.expiresAt > input.nowMs) {
    throw new WorkspaceError(
      'workspace_lease_lost',
      `lease ${input.leaseId} does not match current lease on workspace ${record.id}`,
    );
  }
  const workspace: WorkspaceRecord = {
    ...record,
    lease: null,
    lastActivityAt: input.nowMs,
    updatedAt: input.nowMs,
    idleExpiresAt:
      record.status === 'active'
        ? Math.min(input.nowMs + input.idleTtlMs, record.hardExpiresAt)
        : record.idleExpiresAt,
  };
  return { workspace, changed: true };
}

export function transitionDestroyWorkspace(
  record: WorkspaceRecord,
  input: { tombstoneTtlMs: number; force?: boolean; nowMs: number },
): { workspace: WorkspaceRecord; changed: boolean; removedSnapshotId?: string } {
  if (record.status === 'destroyed') {
    return { workspace: copyWorkspace(record), changed: false };
  }
  if (record.status === 'active' && record.lease && record.lease.expiresAt > input.nowMs && !input.force) {
    throw new WorkspaceError(
      'workspace_busy',
      `workspace ${record.id} is currently in use and cannot be destroyed`,
    );
  }
  const removedSnapshotId = record.latestSnapshot?.patchRef.id;
  const workspace: WorkspaceRecord = {
    ...record,
    status: 'destroyed',
    lease: null,
    latestSnapshot: null,
    updatedAt: input.nowMs,
    tombstoneUntil: input.nowMs + input.tombstoneTtlMs,
  };
  return {
    workspace,
    changed: true,
    ...(removedSnapshotId ? { removedSnapshotId } : {}),
  };
}
