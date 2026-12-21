import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  DEFAULT_WORKSPACE_TOMBSTONE_DAYS,
  WorkspaceError,
  isWorkspaceId,
  type WorkspaceLease,
  type WorkspaceRecord,
  type WorkspaceSnapshotMeta,
} from '../../workspaceTypes';
import { callCountsTowardLimit, limitRejection } from '../mcp/limits';
import { PatchStore, type PatchStoreOptions } from '../patchStore';
import type {
  BundleDownloadRecord,
  BundleDownloadStore,
  ClaimWorkspaceLeaseStoreInput,
  CreateWorkspaceStoreInput,
  DestroyWorkspaceStoreInput,
  HeartbeatWorkspaceLeaseStoreInput,
  JtiStore,
  McpCallDraft,
  McpCallLogRecord,
  McpCallLogStore,
  McpCallUsage,
  McpReserveResult,
  McpRunRecord,
  McpRunRegister,
  McpRunStore,
  OrchestratorStores,
  ReleaseWorkspaceLeaseStoreInput,
  RepoGrantDraft,
  RepoGrantRecord,
  RepoGrantStore,
  RunKeyRecord,
  RunKeyStore,
  RunLockUpdate,
  RunRecord,
  RunRegister,
  RunStore,
  RunWaitState,
  SaveWorkspaceSnapshotStoreInput,
  VerifyWorkspaceLeaseStoreInput,
  WorkspaceStore,
  WorkspaceSweepResult,
} from './types';
import { MCP_CALL_RETENTION_MS } from './types';

function dropExpired<T>(entries: Map<string, T>, expiresAt: (entry: T) => number, nowMs: number): number {
  let removed = 0;
  for (const [key, entry] of entries) {
    if (expiresAt(entry) <= nowMs) {
      entries.delete(key);
      removed += 1;
    }
  }
  return removed;
}

export class MemoryRunKeyStore implements RunKeyStore {
  private readonly runs = new Map<string, RunKeyRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  async issue(runId: string, ttlMs: number, maxTokens: number): Promise<string> {
    const key = `rk-${randomBytes(24).toString('base64url')}`;
    this.runs.set(runId, {
      runId,
      key,
      expiresAt: this.now() + ttlMs,
      maxTokens,
      used: 0,
      revoked: false,
    });
    return key;
  }

  async findByKey(key: string): Promise<RunKeyRecord | undefined> {
    const given = Buffer.from(key);
    for (const run of this.runs.values()) {
      const have = Buffer.from(run.key);
      if (have.length === given.length && timingSafeEqual(have, given)) {
        return { ...run };
      }
    }
    return undefined;
  }

  async addUsage(runId: string, tokens: number): Promise<{ used: number; maxTokens: number } | undefined> {
    const run = this.runs.get(runId);
    if (!run) return undefined;
    run.used += tokens;
    return { used: run.used, maxTokens: run.maxTokens };
  }

  async revoke(runId: string): Promise<{ used: number; key: string } | undefined> {
    const run = this.runs.get(runId);
    if (!run) return undefined;
    run.revoked = true;
    return { used: run.used, key: run.key };
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    return dropExpired(this.runs, run => run.expiresAt, nowMs);
  }
}

type UsedJtiEntry = {
  expiresAtMs: number;
  runKey: string;
};

export class MemoryJtiStore implements JtiStore {
  private readonly usedJtis = new Map<string, UsedJtiEntry>();

  constructor(private readonly now: () => number = Date.now) {}

  async consume(jti: string, expiresAtMs: number, runKey: string): Promise<boolean> {
    const nowMs = this.now();
    await this.sweepExpired(nowMs);
    const existing = this.usedJtis.get(jti);
    if (existing) return !!runKey && existing.runKey === runKey;
    this.usedJtis.set(jti, { expiresAtMs, runKey });
    return true;
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    return dropExpired(this.usedJtis, entry => entry.expiresAtMs, nowMs);
  }
}

function copyMcpRun(record: McpRunRecord): McpRunRecord {
  return { ...record, upstreams: [...record.upstreams] };
}

function copyRun(record: RunRecord): RunRecord {
  return { ...record, upstreams: [...record.upstreams], extra: { ...record.extra } };
}

export class MemoryMcpRunStore implements McpRunStore {
  private readonly runs = new Map<string, McpRunRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  async register(input: McpRunRegister): Promise<McpRunRecord> {
    const existing = this.runs.get(input.runId);
    if (existing) return copyMcpRun(existing);
    const record: McpRunRecord = {
      runId: input.runId,
      initiator: input.initiator,
      verified: input.verified,
      upstreams: [...input.upstreams],
      expiresAt: this.now() + input.ttlMs,
    };
    this.runs.set(input.runId, record);
    return copyMcpRun(record);
  }

  async find(runId: string): Promise<McpRunRecord | undefined> {
    const record = this.runs.get(runId);
    if (!record || record.expiresAt <= this.now()) return undefined;
    return copyMcpRun(record);
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    return dropExpired(this.runs, record => record.expiresAt, nowMs);
  }
}

export class MemoryRunStore implements RunStore {
  private readonly runs = new Map<string, RunRecord>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly extended: Array<(runId: string, expiresAt: number) => void> = [];

  constructor(private readonly now: () => number = Date.now) {}

  /** Notified after expiry is extended, so child rows can follow the run. */
  onExtended(listener: (runId: string, expiresAt: number) => void): void {
    this.extended.push(listener);
  }

  async register(input: RunRegister): Promise<RunRecord> {
    const existing = this.runs.get(input.runId);
    if (existing) return copyRun(existing);
    const record: RunRecord = {
      runId: input.runId,
      trigger: input.trigger,
      initiator: input.initiator,
      verified: input.verified,
      upstreams: [...input.upstreams],
      maxTokens: input.maxTokens,
      usedTokens: 0,
      accumulatedKey: null,
      waiting: false,
      waitReason: null,
      expiresAt: this.now() + input.ttlMs,
      extra: {},
    };
    this.runs.set(input.runId, record);
    return copyRun(record);
  }

  async find(runId: string, options?: { includeExpired?: boolean }): Promise<RunRecord | undefined> {
    const record = this.runs.get(runId);
    if (!record) return undefined;
    if (!options?.includeExpired && record.expiresAt <= this.now()) return undefined;
    return copyRun(record);
  }

  async extendExpiry(runId: string, ttlMs: number): Promise<void> {
    const record = this.runs.get(runId);
    if (!record) return;
    record.expiresAt = Math.max(record.expiresAt, this.now() + ttlMs);
    for (const listener of this.extended) listener(runId, record.expiresAt);
  }

  async accumulateUsage(runId: string, key: string, used: number): Promise<{ usedTokens: number } | undefined> {
    const record = this.runs.get(runId);
    if (!record) return undefined;
    if (record.accumulatedKey === key) return { usedTokens: record.usedTokens };
    record.usedTokens += used;
    record.accumulatedKey = key;
    return { usedTokens: record.usedTokens };
  }

  async setWaiting(runId: string, waiting: RunWaitState | null): Promise<void> {
    const record = this.runs.get(runId);
    if (!record) return;
    if (waiting === null) {
      record.waiting = false;
      record.waitReason = null;
      return;
    }
    record.waiting = waiting.waiting;
    record.waitReason = waiting.reason;
  }

  async lockRun<T>(
    runId: string,
    fn: (record: RunRecord | undefined) => Promise<{ result: T; update?: RunLockUpdate }>,
  ): Promise<T> {
    return this.lock(runId, async () => {
      // Re-read after the mutex is ours so a refresh that just committed is visible.
      const record = await this.find(runId, { includeExpired: true });
      const out = await fn(record);
      const live = this.runs.get(runId);
      if (live && out.update) applyRunUpdate(live, out.update);
      return out.result;
    });
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    return dropExpired(this.runs, record => record.expiresAt, nowMs);
  }

  private lock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(runId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(runId, tail);
    // Drop the entry once this is still the last link, so ended runs do not pile up.
    void tail.then(() => {
      if (this.chains.get(runId) === tail) this.chains.delete(runId);
    });
    return run;
  }
}

type StoredGrant = RepoGrantRecord & { expiresAt: number };
type StoredDownload = BundleDownloadRecord & { expiresAt: number };

export class MemoryRepoGrantStore implements RepoGrantStore {
  private readonly rows: StoredGrant[] = [];
  private nextId = 1;

  constructor(private readonly now: () => number = Date.now) {}

  alignExpiry(runId: string, expiresAt: number): void {
    for (const row of this.rows) {
      if (row.runId === runId && row.expiresAt < expiresAt) row.expiresAt = expiresAt;
    }
  }

  async record(input: RepoGrantDraft): Promise<RepoGrantRecord> {
    const row: StoredGrant = {
      id: String(this.nextId++),
      runId: input.runId,
      repo: input.repo,
      branch: input.branch,
      requester: input.requester,
      initiator: input.initiator,
      approver: input.approver,
      decision: input.decision,
      reason: input.reason,
      createdAt: this.now(),
      expiresAt: input.expiresAt,
    };
    this.rows.push(row);
    return publicGrant(row);
  }

  async listRepoGrantsByRun(runId: string): Promise<RepoGrantRecord[]> {
    return this.rows.filter(row => row.runId === runId).map(publicGrant);
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    const before = this.rows.length;
    const kept = this.rows.filter(row => row.expiresAt > nowMs);
    this.rows.length = 0;
    this.rows.push(...kept);
    return before - this.rows.length;
  }
}

export class MemoryBundleDownloadStore implements BundleDownloadStore {
  private readonly rows: StoredDownload[] = [];
  private nextId = 1;

  constructor(private readonly now: () => number = Date.now) {}

  alignExpiry(runId: string, expiresAt: number): void {
    for (const row of this.rows) {
      if (row.runId === runId && row.expiresAt < expiresAt) row.expiresAt = expiresAt;
    }
  }

  async record(input: { runId: string; repo: string; branch: string; expiresAt: number }): Promise<BundleDownloadRecord> {
    const row: StoredDownload = {
      id: String(this.nextId++),
      runId: input.runId,
      repo: input.repo,
      branch: input.branch,
      createdAt: this.now(),
      expiresAt: input.expiresAt,
    };
    this.rows.push(row);
    return publicDownload(row);
  }

  async listBundleDownloadsByRun(runId: string): Promise<BundleDownloadRecord[]> {
    return this.rows.filter(row => row.runId === runId).map(publicDownload);
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    const before = this.rows.length;
    const kept = this.rows.filter(row => row.expiresAt > nowMs);
    this.rows.length = 0;
    this.rows.push(...kept);
    return before - this.rows.length;
  }
}

function publicGrant(row: StoredGrant): RepoGrantRecord {
  return {
    id: row.id,
    runId: row.runId,
    repo: row.repo,
    branch: row.branch,
    requester: row.requester,
    initiator: row.initiator,
    approver: row.approver,
    decision: row.decision,
    reason: row.reason,
    createdAt: row.createdAt,
  };
}

function publicDownload(row: StoredDownload): BundleDownloadRecord {
  return {
    id: row.id,
    runId: row.runId,
    repo: row.repo,
    branch: row.branch,
    createdAt: row.createdAt,
  };
}

function applyRunUpdate(record: RunRecord, update: RunLockUpdate) {
  if (update.extra) record.extra = { ...update.extra };
  if (update.trigger) record.trigger = update.trigger;
}

export class MemoryMcpCallLogStore implements McpCallLogStore {
  private readonly rows = new Map<string, McpCallLogRecord>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private nextId = 1;

  constructor(private readonly now: () => number = Date.now) {}

  async append(entry: McpCallDraft): Promise<McpCallLogRecord> {
    return this.insert({ ...entry, createdAt: this.now() });
  }

  async reserveOrReject(args: {
    runId: string;
    initiator: string | null;
    upstream: string | null;
    tool: string;
    params: unknown;
    maxCalls: number;
    maxBytes: number;
    runMaxCalls?: number;
    runMaxBytes?: number;
  }): Promise<McpReserveResult> {
    return this.lock(args.runId, async () => {
      const runUsage = this.usageOf(args.runId);
      const upstreamUsage = args.upstream === null ? runUsage : this.usageOf(args.runId, args.upstream);
      const rejection = limitRejection(runUsage, upstreamUsage, args);
      if (rejection) {
        this.insert({
          runId: args.runId,
          initiator: args.initiator,
          upstream: args.upstream,
          tool: args.tool,
          params: args.params,
          resultCount: 0,
          bytes: 0,
          durationMs: 0,
          outcome: 'over_limit',
          createdAt: this.now(),
        });
        return { ok: false as const, ...rejection };
      }
      const row = this.insert({
        runId: args.runId,
        initiator: args.initiator,
        upstream: args.upstream,
        tool: args.tool,
        params: args.params,
        resultCount: 0,
        bytes: 0,
        durationMs: 0,
        outcome: 'pending',
        createdAt: this.now(),
      });
      return { ok: true as const, id: row.id };
    });
  }

  async finalize(
    id: string,
    patch: { outcome: McpCallDraft['outcome']; bytes: number; durationMs: number; resultCount: number },
  ): Promise<void> {
    const row = this.rows.get(id);
    if (!row) throw new Error(`mcp call ${id} not found`);
    row.outcome = patch.outcome;
    row.bytes = patch.bytes;
    row.durationMs = patch.durationMs;
    row.resultCount = patch.resultCount;
  }

  async usage(runId: string): Promise<McpCallUsage> {
    return this.usageOf(runId);
  }

  async listByRun(runId: string): Promise<McpCallLogRecord[]> {
    return [...this.rows.values()].filter(row => row.runId === runId).map(row => ({ ...row }));
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    const cutoff = nowMs - MCP_CALL_RETENTION_MS;
    let removed = 0;
    for (const [id, row] of this.rows) {
      if (row.createdAt <= cutoff) {
        this.rows.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  private usageOf(runId: string, upstream?: string): McpCallUsage {
    let calls = 0;
    let bytes = 0;
    for (const row of this.rows.values()) {
      if (row.runId !== runId || (upstream !== undefined && row.upstream !== upstream) || !callCountsTowardLimit(row.outcome, row.bytes)) continue;
      calls += 1;
      bytes += row.bytes;
    }
    return { calls, bytes };
  }

  private insert(entry: Omit<McpCallLogRecord, 'id'>): McpCallLogRecord {
    const row: McpCallLogRecord = { ...entry, id: String(this.nextId++) };
    this.rows.set(row.id, row);
    return { ...row };
  }

  private lock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(runId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(runId, tail);
    // Drop the entry once this is still the last link, so ended runs do not pile up.
    void tail.then(() => {
      if (this.chains.get(runId) === tail) this.chains.delete(runId);
    });
    return run;
  }
}

const DEFAULT_TOMBSTONE_TTL_MS = DEFAULT_WORKSPACE_TOMBSTONE_DAYS * 24 * 3600_000;

function copySnapshot(snap: WorkspaceSnapshotMeta | null): WorkspaceSnapshotMeta | null {
  if (!snap) return null;
  return { ...snap, patchRef: { ...snap.patchRef } };
}

function copyLease(lease: WorkspaceLease | null): WorkspaceLease | null {
  return lease ? { ...lease } : null;
}

function copyWorkspace(record: WorkspaceRecord): WorkspaceRecord {
  return {
    ...record,
    lease: copyLease(record.lease),
    latestSnapshot: copySnapshot(record.latestSnapshot),
  };
}

function isWorkspaceExpiredAt(record: WorkspaceRecord, nowMs: number): boolean {
  if (record.status !== 'active') return false;
  if (nowMs >= record.hardExpiresAt) return true;
  const hasLiveLease = record.lease !== null && record.lease.expiresAt > nowMs;
  return !hasLiveLease && nowMs >= record.idleExpiresAt;
}

export class MemoryWorkspaceStore implements WorkspaceStore {
  private readonly workspaces = new Map<string, WorkspaceRecord>();
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(private readonly now: () => number = Date.now) {}

  async create(input: CreateWorkspaceStoreInput): Promise<{ workspace: WorkspaceRecord; lease?: WorkspaceLease }> {
    const owner = input.owner.trim();
    if (!owner) throw new WorkspaceError('workspace_not_found', 'workspace owner is required');
    const nowMs = this.now();
    const id = `ws-${randomBytes(16).toString('hex')}`;
    const hardExpiresAt = nowMs + input.maxLifetimeMs;
    const idleExpiresAt = Math.min(nowMs + input.idleTtlMs, hardExpiresAt);
    const lease: WorkspaceLease | null = input.initialLease
      ? {
          leaseId: `lease-${randomBytes(16).toString('hex')}`,
          holder: input.initialLease.holder,
          expiresAt: Math.min(nowMs + input.initialLease.leaseTtlMs, hardExpiresAt),
          heartbeatAt: nowMs,
          ...(input.initialLease.sandboxQueue ? { sandboxQueue: input.initialLease.sandboxQueue } : {}),
          ...(input.initialLease.worktreePath ? { worktreePath: input.initialLease.worktreePath } : {}),
        }
      : null;

    const record: WorkspaceRecord = {
      id,
      owner,
      status: 'active',
      ...(input.repo ? { repo: input.repo } : {}),
      ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
      createdAt: nowMs,
      updatedAt: nowMs,
      lastActivityAt: nowMs,
      idleExpiresAt,
      hardExpiresAt,
      lease,
      latestSnapshot: null,
    };
    this.workspaces.set(id, record);
    return {
      workspace: copyWorkspace(record),
      ...(lease ? { lease: { ...lease } } : {}),
    };
  }

  async inspect(
    workspaceId: string,
    owner: string,
    tombstoneTtlMs = DEFAULT_TOMBSTONE_TTL_MS,
  ): Promise<WorkspaceRecord> {
    if (!isWorkspaceId(workspaceId)) {
      throw new WorkspaceError('workspace_not_found', `workspace ${workspaceId} not found`);
    }
    return this.lock(workspaceId, async () => {
      const nowMs = this.now();
      const record = this.requireOwned(workspaceId, owner, nowMs, tombstoneTtlMs);
      return copyWorkspace(record);
    });
  }

  async listByOwner(
    owner: string,
    options: { includeTombstones?: boolean; tombstoneTtlMs?: number } = {},
  ): Promise<WorkspaceRecord[]> {
    const nowMs = this.now();
    const tombstoneTtlMs = options.tombstoneTtlMs ?? DEFAULT_TOMBSTONE_TTL_MS;
    const out: WorkspaceRecord[] = [];
    for (const [id, record] of this.workspaces) {
      if (record.owner !== owner) continue;
      if (this.applyExpiryTransition(record, nowMs, tombstoneTtlMs)) {
        // Tombstone expired past retention: remove lazily.
        this.workspaces.delete(id);
        continue;
      }
      if (!options.includeTombstones && record.status !== 'active') continue;
      out.push(copyWorkspace(record));
    }
    out.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    return out;
  }

  async claimLease(
    input: ClaimWorkspaceLeaseStoreInput,
  ): Promise<{ workspace: WorkspaceRecord; lease: WorkspaceLease }> {
    if (!isWorkspaceId(input.workspaceId)) {
      throw new WorkspaceError('workspace_not_found', `workspace ${input.workspaceId} not found`);
    }
    return this.lock(input.workspaceId, async () => {
      const nowMs = this.now();
      const record = this.requireActive(input.workspaceId, input.owner, nowMs, input.tombstoneTtlMs);
      const current = record.lease;
      if (current && current.expiresAt > nowMs) {
        if (current.holder !== input.holder) {
          throw new WorkspaceError(
            'workspace_busy',
            `workspace ${input.workspaceId} is currently leased by another execution`,
          );
        }
        // Idempotent retry by the same holder: extend existing lease.
        const renewed: WorkspaceLease = {
          ...current,
          expiresAt: Math.min(nowMs + input.leaseTtlMs, record.hardExpiresAt),
          heartbeatAt: nowMs,
          ...(input.sandboxQueue ? { sandboxQueue: input.sandboxQueue } : {}),
          ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
        };
        record.lease = renewed;
        record.lastActivityAt = nowMs;
        record.updatedAt = nowMs;
        record.idleExpiresAt = Math.min(nowMs + input.idleTtlMs, record.hardExpiresAt);
        return { workspace: copyWorkspace(record), lease: { ...renewed } };
      }

      const lease: WorkspaceLease = {
        leaseId: `lease-${randomBytes(16).toString('hex')}`,
        holder: input.holder,
        expiresAt: Math.min(nowMs + input.leaseTtlMs, record.hardExpiresAt),
        heartbeatAt: nowMs,
        ...(input.sandboxQueue ? { sandboxQueue: input.sandboxQueue } : {}),
        ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
      };
      record.lease = lease;
      record.lastActivityAt = nowMs;
      record.updatedAt = nowMs;
      record.idleExpiresAt = Math.min(nowMs + input.idleTtlMs, record.hardExpiresAt);
      return { workspace: copyWorkspace(record), lease: { ...lease } };
    });
  }

  async verifyLease(
    input: VerifyWorkspaceLeaseStoreInput,
  ): Promise<{ workspace: WorkspaceRecord; lease: WorkspaceLease }> {
    if (!isWorkspaceId(input.workspaceId)) {
      throw new WorkspaceError('workspace_not_found', `workspace ${input.workspaceId} not found`);
    }
    return this.lock(input.workspaceId, async () => {
      const nowMs = this.now();
      const record = this.requireActive(input.workspaceId, input.owner, nowMs, input.tombstoneTtlMs);
      if (!record.lease || record.lease.leaseId !== input.leaseId || record.lease.expiresAt <= nowMs) {
        throw new WorkspaceError(
          'workspace_lease_lost',
          `lease ${input.leaseId} on workspace ${input.workspaceId} is missing or expired`,
        );
      }
      if (
        input.expectedWorktreePath !== undefined &&
        record.lease.worktreePath !== input.expectedWorktreePath
      ) {
        throw new WorkspaceError(
          'workspace_lease_lost',
          `worktree path does not match active lease binding on workspace ${input.workspaceId}`,
        );
      }
      if (
        input.expectedSandboxQueue !== undefined &&
        record.lease.sandboxQueue !== input.expectedSandboxQueue
      ) {
        throw new WorkspaceError(
          'workspace_lease_lost',
          `sandbox queue does not match active lease binding on workspace ${input.workspaceId}`,
        );
      }
      return { workspace: copyWorkspace(record), lease: { ...record.lease } };
    });
  }

  async heartbeatLease(input: HeartbeatWorkspaceLeaseStoreInput): Promise<WorkspaceLease> {
    if (!isWorkspaceId(input.workspaceId)) {
      throw new WorkspaceError('workspace_not_found', `workspace ${input.workspaceId} not found`);
    }
    return this.lock(input.workspaceId, async () => {
      const nowMs = this.now();
      const record = this.requireActive(input.workspaceId, input.owner, nowMs, input.tombstoneTtlMs);
      if (!record.lease || record.lease.leaseId !== input.leaseId || record.lease.expiresAt <= nowMs) {
        throw new WorkspaceError(
          'workspace_lease_lost',
          `lease ${input.leaseId} on workspace ${input.workspaceId} is missing or expired`,
        );
      }
      const next: WorkspaceLease = {
        ...record.lease,
        expiresAt: Math.min(nowMs + input.leaseTtlMs, record.hardExpiresAt),
        heartbeatAt: nowMs,
        ...(input.sandboxQueue !== undefined ? { sandboxQueue: input.sandboxQueue } : {}),
        ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
      };
      record.lease = next;
      record.lastActivityAt = nowMs;
      record.updatedAt = nowMs;
      record.idleExpiresAt = Math.min(nowMs + input.idleTtlMs, record.hardExpiresAt);
      return { ...next };
    });
  }

  async saveSnapshot(
    input: SaveWorkspaceSnapshotStoreInput,
  ): Promise<{ workspace: WorkspaceRecord; previousSnapshotId?: string }> {
    if (!isWorkspaceId(input.workspaceId)) {
      throw new WorkspaceError('workspace_not_found', `workspace ${input.workspaceId} not found`);
    }
    return this.lock(input.workspaceId, async () => {
      const nowMs = this.now();
      const record = this.requireActive(input.workspaceId, input.owner, nowMs, DEFAULT_TOMBSTONE_TTL_MS);
      if (!record.lease || record.lease.leaseId !== input.leaseId || record.lease.expiresAt <= nowMs) {
        throw new WorkspaceError(
          'workspace_lease_lost',
          `lease ${input.leaseId} on workspace ${input.workspaceId} is missing or expired`,
        );
      }
      const previousSnapshotId = record.latestSnapshot?.patchRef.id;
      record.latestSnapshot = copySnapshot(input.snapshot);
      if (input.repo !== undefined) record.repo = input.repo;
      if (input.baseBranch !== undefined) record.baseBranch = input.baseBranch;
      record.lastActivityAt = nowMs;
      record.updatedAt = nowMs;
      return {
        workspace: copyWorkspace(record),
        ...(previousSnapshotId && previousSnapshotId !== input.snapshot.patchRef.id
          ? { previousSnapshotId }
          : {}),
      };
    });
  }

  async releaseLease(input: ReleaseWorkspaceLeaseStoreInput): Promise<WorkspaceRecord> {
    if (!isWorkspaceId(input.workspaceId)) {
      throw new WorkspaceError('workspace_not_found', `workspace ${input.workspaceId} not found`);
    }
    return this.lock(input.workspaceId, async () => {
      const nowMs = this.now();
      const record = this.requireOwned(input.workspaceId, input.owner, nowMs, DEFAULT_TOMBSTONE_TTL_MS);
      if (!record.lease) return copyWorkspace(record);
      if (record.lease.leaseId !== input.leaseId && record.lease.expiresAt > nowMs) {
        throw new WorkspaceError(
          'workspace_lease_lost',
          `lease ${input.leaseId} does not match current lease on workspace ${input.workspaceId}`,
        );
      }
      record.lease = null;
      record.lastActivityAt = nowMs;
      record.updatedAt = nowMs;
      if (record.status === 'active') {
        record.idleExpiresAt = Math.min(nowMs + input.idleTtlMs, record.hardExpiresAt);
      }
      return copyWorkspace(record);
    });
  }

  async destroy(
    input: DestroyWorkspaceStoreInput,
  ): Promise<{ workspace: WorkspaceRecord; removedSnapshotId?: string }> {
    if (!isWorkspaceId(input.workspaceId)) {
      throw new WorkspaceError('workspace_not_found', `workspace ${input.workspaceId} not found`);
    }
    return this.lock(input.workspaceId, async () => {
      const nowMs = this.now();
      const record = this.requireOwned(input.workspaceId, input.owner, nowMs, input.tombstoneTtlMs);
      if (record.status === 'destroyed') {
        return { workspace: copyWorkspace(record) };
      }
      if (record.status === 'active' && record.lease && record.lease.expiresAt > nowMs && !input.force) {
        throw new WorkspaceError(
          'workspace_busy',
          `workspace ${input.workspaceId} is currently in use and cannot be destroyed`,
        );
      }
      const removedSnapshotId = record.latestSnapshot?.patchRef.id;
      record.status = 'destroyed';
      record.lease = null;
      record.latestSnapshot = null;
      record.updatedAt = nowMs;
      record.tombstoneUntil = nowMs + input.tombstoneTtlMs;
      return {
        workspace: copyWorkspace(record),
        ...(removedSnapshotId ? { removedSnapshotId } : {}),
      };
    });
  }

  async sweepWorkspaces(tombstoneTtlMs: number, nowMs = this.now()): Promise<WorkspaceSweepResult> {
    let expired = 0;
    let purgedTombstones = 0;
    const expiredSnapshotIds: string[] = [];
    for (const [id, record] of this.workspaces) {
      if (record.status === 'active' && isWorkspaceExpiredAt(record, nowMs)) {
        if (record.latestSnapshot) expiredSnapshotIds.push(record.latestSnapshot.patchRef.id);
        record.status = 'expired';
        record.lease = null;
        record.latestSnapshot = null;
        record.updatedAt = nowMs;
        record.tombstoneUntil = nowMs + tombstoneTtlMs;
        expired += 1;
      } else if (
        record.status !== 'active' &&
        record.tombstoneUntil !== undefined &&
        record.tombstoneUntil <= nowMs
      ) {
        this.workspaces.delete(id);
        purgedTombstones += 1;
      }
    }
    return { expired, purgedTombstones, expiredSnapshotIds };
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    const res = await this.sweepWorkspaces(DEFAULT_TOMBSTONE_TTL_MS, nowMs);
    return res.expired + res.purgedTombstones;
  }

  /**
   * Transitions an expired active workspace to a tombstone, or returns `true`
   * when an existing tombstone has passed `tombstoneUntil` and should be deleted.
   */
  private applyExpiryTransition(record: WorkspaceRecord, nowMs: number, tombstoneTtlMs: number): boolean {
    if (record.status === 'active' && isWorkspaceExpiredAt(record, nowMs)) {
      record.status = 'expired';
      record.lease = null;
      record.latestSnapshot = null;
      record.updatedAt = nowMs;
      record.tombstoneUntil = nowMs + tombstoneTtlMs;
      return false;
    }
    if (record.status !== 'active' && record.tombstoneUntil !== undefined && record.tombstoneUntil <= nowMs) {
      return true;
    }
    return false;
  }

  private requireOwned(
    workspaceId: string,
    owner: string,
    nowMs: number,
    tombstoneTtlMs: number,
  ): WorkspaceRecord {
    const record = this.workspaces.get(workspaceId);
    if (!record || record.owner !== owner) {
      throw new WorkspaceError('workspace_not_found', `workspace ${workspaceId} not found`);
    }
    if (this.applyExpiryTransition(record, nowMs, tombstoneTtlMs)) {
      this.workspaces.delete(workspaceId);
      throw new WorkspaceError('workspace_not_found', `workspace ${workspaceId} not found`);
    }
    return record;
  }

  private requireActive(
    workspaceId: string,
    owner: string,
    nowMs: number,
    tombstoneTtlMs: number,
  ): WorkspaceRecord {
    const record = this.requireOwned(workspaceId, owner, nowMs, tombstoneTtlMs);
    if (record.status === 'expired') {
      throw new WorkspaceError('workspace_expired', `workspace ${workspaceId} has expired`);
    }
    if (record.status === 'destroyed') {
      throw new WorkspaceError('workspace_destroyed', `workspace ${workspaceId} has been destroyed`);
    }
    return record;
  }

  private lock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(workspaceId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(workspaceId, tail);
    void tail.then(() => {
      if (this.chains.get(workspaceId) === tail) this.chains.delete(workspaceId);
    });
    return run;
  }
}

export function createMemoryOrchestratorStores(
  options: { now?: () => number; patchStore?: PatchStoreOptions } = {},
): OrchestratorStores {
  const now = options.now ?? Date.now;
  const runKeys = new MemoryRunKeyStore(now);
  const patches = new PatchStore({ now, ...options.patchStore });
  const jtis = new MemoryJtiStore(now);
  const mcpRuns = new MemoryMcpRunStore(now);
  const mcpCalls = new MemoryMcpCallLogStore(now);
  const runs = new MemoryRunStore(now);
  const repoGrants = new MemoryRepoGrantStore(now);
  const bundleDownloads = new MemoryBundleDownloadStore(now);
  const workspaces = new MemoryWorkspaceStore(now);
  runs.onExtended((runId, expiresAt) => {
    repoGrants.alignExpiry(runId, expiresAt);
    bundleDownloads.alignExpiry(runId, expiresAt);
  });

  return {
    kind: 'memory',
    runKeys,
    patches,
    jtis,
    mcpRuns,
    mcpCalls,
    runs,
    repoGrants,
    bundleDownloads,
    workspaces,
    async sweepExpired(nowMs = now()) {
      const wsSweep = await workspaces.sweepWorkspaces(DEFAULT_TOMBSTONE_TTL_MS, nowMs);
      await Promise.all(wsSweep.expiredSnapshotIds.map(id => patches.remove(id).catch(() => {})));
      const [rk, p, j, mcp, calls, runRows, grants, downloads] = await Promise.all([
        runKeys.sweepExpired(nowMs),
        patches.sweep(undefined, nowMs).then(r => r.length),
        jtis.sweepExpired(nowMs),
        mcpRuns.sweepExpired(nowMs),
        mcpCalls.sweepExpired(nowMs),
        runs.sweepExpired(nowMs),
        repoGrants.sweepExpired(nowMs),
        bundleDownloads.sweepExpired(nowMs),
      ]);
      return {
        runKeys: rk,
        patches: p,
        jtis: j,
        mcpRuns: mcp,
        mcpCalls: calls,
        runs: runRows,
        repoGrants: grants,
        bundleDownloads: downloads,
        workspaces: wsSweep.expired + wsSweep.purgedTombstones,
      };
    },
    async close() {},
  };
}
