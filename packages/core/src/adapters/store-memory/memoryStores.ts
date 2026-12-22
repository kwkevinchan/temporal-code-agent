import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  DEFAULT_TOMBSTONE_TTL_MS,
  assertValidWorkspaceId,
  buildNewWorkspaceRecord,
  copyWorkspace,
  expireWorkspaceRecord,
  isTombstonePurgeableAt,
  isWorkspaceExpiredAt,
  resolveActiveOrTombstone,
  transitionClaimLease,
  transitionDestroyWorkspace,
  transitionHeartbeatLease,
  transitionReleaseLease,
  transitionSaveSnapshot,
  transitionVerifyLease,
} from '../../domain/workspace/rules';
import {
  WorkspaceError,
  type WorkspaceLease,
  type WorkspaceRecord,
} from '../../domain/workspace/types';
import {
  MCP_CALL_RETENTION_MS,
  type BundleDownloadRecord,
  type BundleDownloadStore,
  type ClaimWorkspaceLeaseStoreInput,
  type CreateWorkspaceStoreInput,
  type DestroyWorkspaceStoreInput,
  type HeartbeatWorkspaceLeaseStoreInput,
  type JtiStore,
  type McpCallDraft,
  type McpCallLogRecord,
  type McpCallLogStore,
  type McpCallUsage,
  type McpReserveResult,
  type McpRunRecord,
  type McpRunRegister,
  type McpRunStore,
  type OrchestratorStores,
  type ReleaseWorkspaceLeaseStoreInput,
  type RepoGrantDraft,
  type RepoGrantRecord,
  type RepoGrantStore,
  type RunKeyRecord,
  type RunKeyStore,
  type RunLockUpdate,
  type RunRecord,
  type RunRegister,
  type RunStore,
  type RunWaitState,
  type SaveWorkspaceSnapshotStoreInput,
  type VerifyWorkspaceLeaseStoreInput,
  type WorkspaceStore,
  type WorkspaceSweepResult,
} from '../../domain/ledger/ports';
import {
  applyAccumulateUsage,
  callCountsTowardLimit,
  isJtiRetryAllowed,
  limitRejection,
  nextExtendedExpiry,
} from '../../domain/ledger/rules';
import { PatchStore, type PatchStoreOptions } from './filePatchStore';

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

function createKeyedMutex() {
  const chains = new Map<string, Promise<unknown>>();
  return function lock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = chains.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    chains.set(key, tail);
    // Drop the entry once this is still the last link, so ended keys do not pile up.
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key);
    });
    return run;
  };
}

function randomWorkspaceId(): string {
  return `ws-${randomBytes(16).toString('hex')}`;
}

function randomLeaseId(): string {
  return `lease-${randomBytes(16).toString('hex')}`;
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
    if (existing) return isJtiRetryAllowed(existing.runKey, runKey);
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

/** Legacy fallback store for rows written before `orchestrator_runs`. */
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
  private readonly lock = createKeyedMutex();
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
    record.expiresAt = nextExtendedExpiry(record.expiresAt, ttlMs, this.now());
    for (const listener of this.extended) listener(runId, record.expiresAt);
  }

  async accumulateUsage(runId: string, key: string, used: number): Promise<{ usedTokens: number } | undefined> {
    const record = this.runs.get(runId);
    if (!record) return undefined;
    const next = applyAccumulateUsage(record, key, used);
    if (next.changed) {
      record.usedTokens = next.usedTokens;
      record.accumulatedKey = next.accumulatedKey;
    }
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
      if (live && out.update) {
        if (out.update.extra) live.extra = { ...out.update.extra };
        if (out.update.trigger) live.trigger = out.update.trigger;
      }
      return out.result;
    });
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    return dropExpired(this.runs, record => record.expiresAt, nowMs);
  }
}

type StoredGrant = RepoGrantRecord & { expiresAt: number };
type StoredDownload = BundleDownloadRecord & { expiresAt: number };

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

export class MemoryMcpCallLogStore implements McpCallLogStore {
  private readonly rows = new Map<string, McpCallLogRecord>();
  private readonly lock = createKeyedMutex();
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
      const row = this.insert({
        runId: args.runId,
        initiator: args.initiator,
        upstream: args.upstream,
        tool: args.tool,
        params: args.params,
        resultCount: 0,
        bytes: 0,
        durationMs: 0,
        outcome: rejection ? 'over_limit' : 'pending',
        createdAt: this.now(),
      });
      if (rejection) return { ok: false as const, ...rejection };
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
    return dropExpired(this.rows, row => row.createdAt, cutoff);
  }

  private usageOf(runId: string, upstream?: string): McpCallUsage {
    let calls = 0;
    let bytes = 0;
    for (const row of this.rows.values()) {
      if (
        row.runId !== runId ||
        (upstream !== undefined && row.upstream !== upstream) ||
        !callCountsTowardLimit(row.outcome, row.bytes)
      ) {
        continue;
      }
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
}

export class MemoryWorkspaceStore implements WorkspaceStore {
  private readonly workspaces = new Map<string, WorkspaceRecord>();
  private readonly lock = createKeyedMutex();

  constructor(private readonly now: () => number = Date.now) {}

  async create(input: CreateWorkspaceStoreInput): Promise<{ workspace: WorkspaceRecord; lease?: WorkspaceLease }> {
    const created = buildNewWorkspaceRecord({
      id: randomWorkspaceId(),
      owner: input.owner,
      repo: input.repo,
      baseBranch: input.baseBranch,
      idleTtlMs: input.idleTtlMs,
      maxLifetimeMs: input.maxLifetimeMs,
      initialLease: input.initialLease
        ? { ...input.initialLease, leaseId: randomLeaseId() }
        : undefined,
      nowMs: this.now(),
    });
    this.workspaces.set(created.workspace.id, created.workspace);
    return {
      workspace: copyWorkspace(created.workspace),
      ...(created.lease ? { lease: { ...created.lease } } : {}),
    };
  }

  async inspect(
    workspaceId: string,
    owner: string,
    tombstoneTtlMs = DEFAULT_TOMBSTONE_TTL_MS,
  ): Promise<WorkspaceRecord> {
    assertValidWorkspaceId(workspaceId);
    return this.lock(workspaceId, async () => {
      const record = this.resolveOwned(workspaceId, owner, this.now(), tombstoneTtlMs);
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
      if (record.status === 'active' && isWorkspaceExpiredAt(record, nowMs)) {
        const expired = expireWorkspaceRecord(record, nowMs, tombstoneTtlMs);
        this.workspaces.set(id, expired);
        if (options.includeTombstones) out.push(copyWorkspace(expired));
        continue;
      }
      if (isTombstonePurgeableAt(record, nowMs)) {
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
    assertValidWorkspaceId(input.workspaceId);
    return this.lock(input.workspaceId, async () => {
      const nowMs = this.now();
      const record = this.resolveOwned(input.workspaceId, input.owner, nowMs, input.tombstoneTtlMs);
      const next = transitionClaimLease(record, {
        holder: input.holder,
        leaseId: randomLeaseId(),
        leaseTtlMs: input.leaseTtlMs,
        idleTtlMs: input.idleTtlMs,
        sandboxQueue: input.sandboxQueue,
        worktreePath: input.worktreePath,
        nowMs,
      });
      this.workspaces.set(input.workspaceId, next.workspace);
      return { workspace: copyWorkspace(next.workspace), lease: { ...next.lease } };
    });
  }

  async verifyLease(
    input: VerifyWorkspaceLeaseStoreInput,
  ): Promise<{ workspace: WorkspaceRecord; lease: WorkspaceLease }> {
    assertValidWorkspaceId(input.workspaceId);
    return this.lock(input.workspaceId, async () => {
      const nowMs = this.now();
      const record = this.resolveOwned(input.workspaceId, input.owner, nowMs, input.tombstoneTtlMs);
      return transitionVerifyLease(record, {
        leaseId: input.leaseId,
        expectedWorktreePath: input.expectedWorktreePath,
        expectedSandboxQueue: input.expectedSandboxQueue,
        nowMs,
      });
    });
  }

  async heartbeatLease(input: HeartbeatWorkspaceLeaseStoreInput): Promise<WorkspaceLease> {
    assertValidWorkspaceId(input.workspaceId);
    return this.lock(input.workspaceId, async () => {
      const nowMs = this.now();
      const record = this.resolveOwned(input.workspaceId, input.owner, nowMs, input.tombstoneTtlMs);
      const next = transitionHeartbeatLease(record, {
        leaseId: input.leaseId,
        leaseTtlMs: input.leaseTtlMs,
        idleTtlMs: input.idleTtlMs,
        sandboxQueue: input.sandboxQueue,
        worktreePath: input.worktreePath,
        nowMs,
      });
      this.workspaces.set(input.workspaceId, next.workspace);
      return { ...next.lease };
    });
  }

  async saveSnapshot(
    input: SaveWorkspaceSnapshotStoreInput,
  ): Promise<{ workspace: WorkspaceRecord; previousSnapshotId?: string }> {
    assertValidWorkspaceId(input.workspaceId);
    return this.lock(input.workspaceId, async () => {
      const nowMs = this.now();
      const record = this.resolveOwned(input.workspaceId, input.owner, nowMs, DEFAULT_TOMBSTONE_TTL_MS);
      const next = transitionSaveSnapshot(record, {
        leaseId: input.leaseId,
        snapshot: input.snapshot,
        repo: input.repo,
        baseBranch: input.baseBranch,
        nowMs,
      });
      this.workspaces.set(input.workspaceId, next.workspace);
      return {
        workspace: copyWorkspace(next.workspace),
        ...(next.previousSnapshotId ? { previousSnapshotId: next.previousSnapshotId } : {}),
      };
    });
  }

  async releaseLease(input: ReleaseWorkspaceLeaseStoreInput): Promise<WorkspaceRecord> {
    assertValidWorkspaceId(input.workspaceId);
    return this.lock(input.workspaceId, async () => {
      const nowMs = this.now();
      const record = this.resolveOwned(input.workspaceId, input.owner, nowMs, DEFAULT_TOMBSTONE_TTL_MS);
      const next = transitionReleaseLease(record, {
        leaseId: input.leaseId,
        idleTtlMs: input.idleTtlMs,
        nowMs,
      });
      if (next.changed) this.workspaces.set(input.workspaceId, next.workspace);
      return copyWorkspace(next.workspace);
    });
  }

  async destroy(
    input: DestroyWorkspaceStoreInput,
  ): Promise<{ workspace: WorkspaceRecord; removedSnapshotId?: string }> {
    assertValidWorkspaceId(input.workspaceId);
    return this.lock(input.workspaceId, async () => {
      const nowMs = this.now();
      const record = this.resolveOwned(input.workspaceId, input.owner, nowMs, input.tombstoneTtlMs);
      const next = transitionDestroyWorkspace(record, {
        tombstoneTtlMs: input.tombstoneTtlMs,
        force: input.force,
        nowMs,
      });
      if (next.changed) this.workspaces.set(input.workspaceId, next.workspace);
      return {
        workspace: copyWorkspace(next.workspace),
        ...(next.removedSnapshotId ? { removedSnapshotId: next.removedSnapshotId } : {}),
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
        this.workspaces.set(id, expireWorkspaceRecord(record, nowMs, tombstoneTtlMs));
        expired += 1;
      } else if (isTombstonePurgeableAt(record, nowMs)) {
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

  private resolveOwned(
    workspaceId: string,
    owner: string,
    nowMs: number,
    tombstoneTtlMs: number,
  ): WorkspaceRecord {
    const resolved = resolveActiveOrTombstone(
      this.workspaces.get(workspaceId),
      workspaceId,
      owner,
      nowMs,
      tombstoneTtlMs,
    );
    if (resolved.status === 'purge') {
      this.workspaces.delete(workspaceId);
      throw new WorkspaceError('workspace_not_found', `workspace ${workspaceId} not found`);
    }
    if (resolved.transitioned) {
      this.workspaces.set(workspaceId, resolved.record);
    }
    return resolved.record;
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
