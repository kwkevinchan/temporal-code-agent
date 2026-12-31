import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  copyWorkspace,
  isTombstonePurgeableAt,
  isWorkspaceExpiredAt,
  toTombstone,
  DEFAULT_TOMBSTONE_TTL_MS,
} from '../../domain/workspace/rules';
import type { WorkspaceRecord } from '../../domain/workspace/types';
import {
  MCP_CALL_RETENTION_MS,
  type BundleDownloadDraft,
  type BundleDownloadRecord,
  type BundleDownloadStore,
  type JtiStore,
  type McpCallDraft,
  type McpCallLogRecord,
  type McpCallLogStore,
  type McpCallResult,
  type McpCallUsage,
  type McpReserveRequest,
  type McpReserveResult,
  type McpRunRecord,
  type McpRunRegister,
  type McpRunStore,
  type OrchestratorStores,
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
  type WorkspaceSweepResult,
} from '../../domain/ledger/ports';
import {
  addUsageOnce,
  callCountsTowardLimit,
  isJtiRetryAllowed,
  limitRejection,
  nextExtendedExpiry,
} from '../../domain/ledger/rules';
import { addTokenDetail, readTokenDetail, type TokenDetail } from '../../domain/shared/tokenDetail';
import { sweepStores } from '../../domain/ledger/sweep';
import { BaseWorkspaceStore, type LockedWorkspace } from './baseWorkspaceStore';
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

export class MemoryRunKeyStore implements RunKeyStore {
  private readonly runs = new Map<string, RunKeyRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  async issue(runId: string, ttlMs: number, maxTokens: number): Promise<string> {
    const key = `rk-${randomBytes(24).toString('base64url')}`;
    this.runs.set(runId, { runId, key, expiresAt: this.now() + ttlMs, maxTokens, used: 0, revoked: false });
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

  async addUsage(
    runId: string,
    tokens: number,
    detail: TokenDetail = {},
  ): Promise<{ used: number; maxTokens: number } | undefined> {
    const run = this.runs.get(runId);
    if (!run) return undefined;
    run.used += tokens;
    Object.assign(run, addTokenDetail(run, detail));
    return { used: run.used, maxTokens: run.maxTokens };
  }

  async revoke(runId: string): Promise<({ used: number; key: string } & TokenDetail) | undefined> {
    const run = this.runs.get(runId);
    if (!run) return undefined;
    run.revoked = true;
    return { used: run.used, key: run.key, ...readTokenDetail(run) };
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    return dropExpired(this.runs, run => run.expiresAt, nowMs);
  }
}

export class MemoryJtiStore implements JtiStore {
  private readonly usedJtis = new Map<string, { expiresAtMs: number; runKey: string }>();

  constructor(private readonly now: () => number = Date.now) {}

  async consume(jti: string, expiresAtMs: number, runKey: string): Promise<boolean> {
    await this.sweepExpired();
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

  async register({ ttlMs, ...input }: McpRunRegister): Promise<McpRunRecord> {
    const existing = this.runs.get(input.runId);
    if (existing) return copyMcpRun(existing);
    const record = { ...input, upstreams: [...input.upstreams], expiresAt: this.now() + ttlMs };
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

  async register({ ttlMs, ...input }: RunRegister): Promise<RunRecord> {
    const existing = this.runs.get(input.runId);
    if (existing) return copyRun(existing);
    const record: RunRecord = {
      ...input,
      upstreams: [...input.upstreams],
      usedTokens: 0,
      accumulatedKey: null,
      waiting: false,
      waitReason: null,
      expiresAt: this.now() + ttlMs,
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

  async accumulateUsage(
    runId: string,
    key: string,
    used: number,
    detail?: TokenDetail,
  ): Promise<({ usedTokens: number } & TokenDetail) | undefined> {
    const record = this.runs.get(runId);
    if (!record) return undefined;
    Object.assign(record, addUsageOnce(record, key, used, detail));
    return { usedTokens: record.usedTokens, ...readTokenDetail(record) };
  }

  async setWaiting(runId: string, waiting: RunWaitState | null): Promise<void> {
    const record = this.runs.get(runId);
    if (!record) return;
    record.waiting = waiting?.waiting ?? false;
    record.waitReason = waiting?.reason ?? null;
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

type AuditRow<Draft> = Draft & { id: string; createdAt: number };

/** Append-only audit rows that belong to a run and expire with it. */
class MemoryRunAuditRows<Draft extends { runId: string }> {
  private rows: Array<{ row: AuditRow<Draft>; expiresAt: number }> = [];
  private nextId = 1;

  constructor(private readonly now: () => number = Date.now) {}

  alignExpiry(runId: string, expiresAt: number): void {
    for (const entry of this.rows) {
      if (entry.row.runId === runId) entry.expiresAt = Math.max(entry.expiresAt, expiresAt);
    }
  }

  protected append(draft: Draft, expiresAt: number): AuditRow<Draft> {
    const row = { ...draft, id: String(this.nextId++), createdAt: this.now() };
    this.rows.push({ row, expiresAt });
    return { ...row };
  }

  protected listByRun(runId: string): Array<AuditRow<Draft>> {
    return this.rows.filter(({ row }) => row.runId === runId).map(({ row }) => ({ ...row }));
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    const before = this.rows.length;
    this.rows = this.rows.filter(entry => entry.expiresAt > nowMs);
    return before - this.rows.length;
  }
}

export class MemoryRepoGrantStore
  extends MemoryRunAuditRows<Omit<RepoGrantDraft, 'expiresAt'>>
  implements RepoGrantStore
{
  async record({ expiresAt, ...grant }: RepoGrantDraft): Promise<RepoGrantRecord> {
    return this.append(grant, expiresAt);
  }

  async listRepoGrantsByRun(runId: string): Promise<RepoGrantRecord[]> {
    return this.listByRun(runId);
  }
}

export class MemoryBundleDownloadStore
  extends MemoryRunAuditRows<Omit<BundleDownloadDraft, 'expiresAt'>>
  implements BundleDownloadStore
{
  async record({ expiresAt, ...download }: BundleDownloadDraft): Promise<BundleDownloadRecord> {
    return this.append(download, expiresAt);
  }

  async listBundleDownloadsByRun(runId: string): Promise<BundleDownloadRecord[]> {
    return this.listByRun(runId);
  }
}

export class MemoryMcpCallLogStore implements McpCallLogStore {
  private readonly rows = new Map<string, McpCallLogRecord>();
  private readonly lock = createKeyedMutex();
  private nextId = 1;

  constructor(private readonly now: () => number = Date.now) {}

  async append(entry: McpCallDraft): Promise<McpCallLogRecord> {
    return this.insert(entry);
  }

  async reserveOrReject(request: McpReserveRequest): Promise<McpReserveResult> {
    const { runId, initiator, upstream, tool, params } = request;
    return this.lock(runId, async () => {
      const runUsage = this.usageOf(runId);
      const upstreamUsage = upstream === null ? runUsage : this.usageOf(runId, upstream);
      const rejection = limitRejection(runUsage, upstreamUsage, request);
      const row = this.insert({
        runId,
        initiator,
        upstream,
        tool,
        params,
        resultCount: 0,
        bytes: 0,
        durationMs: 0,
        outcome: rejection ? 'over_limit' : 'pending',
      });
      return rejection ? { ok: false, ...rejection } : { ok: true, id: row.id };
    });
  }

  async finalize(id: string, { outcome, bytes, durationMs, resultCount }: McpCallResult): Promise<void> {
    const row = this.rows.get(id);
    if (!row) throw new Error(`mcp call ${id} not found`);
    Object.assign(row, { outcome, bytes, durationMs, resultCount });
  }

  async usage(runId: string): Promise<McpCallUsage> {
    return this.usageOf(runId);
  }

  async listByRun(runId: string): Promise<McpCallLogRecord[]> {
    return [...this.rows.values()].filter(row => row.runId === runId).map(row => ({ ...row }));
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    return dropExpired(this.rows, row => row.createdAt, nowMs - MCP_CALL_RETENTION_MS);
  }

  private usageOf(runId: string, upstream?: string): McpCallUsage {
    let calls = 0;
    let bytes = 0;
    for (const row of this.rows.values()) {
      if (row.runId !== runId || (upstream !== undefined && row.upstream !== upstream)) continue;
      if (!callCountsTowardLimit(row.outcome, row.bytes)) continue;
      calls += 1;
      bytes += row.bytes;
    }
    return { calls, bytes };
  }

  private insert(entry: Omit<McpCallLogRecord, 'id' | 'createdAt'>): McpCallLogRecord {
    const row = { ...entry, id: String(this.nextId++), createdAt: this.now() };
    this.rows.set(row.id, row);
    return { ...row };
  }
}

export class MemoryWorkspaceStore extends BaseWorkspaceStore {
  private readonly workspaces = new Map<string, WorkspaceRecord>();
  private readonly lock = createKeyedMutex();

  constructor(now: () => number = Date.now) {
    super(now);
  }

  protected async insert(record: WorkspaceRecord): Promise<WorkspaceRecord> {
    this.workspaces.set(record.id, copyWorkspace(record));
    return copyWorkspace(record);
  }

  protected withLock<T>(workspaceId: string, fn: (row: LockedWorkspace) => Promise<T>): Promise<T> {
    return this.lock(workspaceId, async () => {
      const stored = this.workspaces.get(workspaceId);
      return fn({
        record: stored && copyWorkspace(stored),
        nowMs: this.now(),
        save: record => this.insert(record),
        remove: async () => void this.workspaces.delete(workspaceId),
      });
    });
  }

  async listByOwner(
    owner: string,
    options: { includeTombstones?: boolean; tombstoneTtlMs?: number } = {},
  ): Promise<WorkspaceRecord[]> {
    const nowMs = this.now();
    this.expireAndPurge(options.tombstoneTtlMs ?? DEFAULT_TOMBSTONE_TTL_MS, nowMs, owner);
    return [...this.workspaces.values()]
      .filter(record => record.owner === owner && (options.includeTombstones || record.status === 'active'))
      .map(copyWorkspace)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  async sweepWorkspaces(tombstoneTtlMs: number, nowMs = this.now()): Promise<WorkspaceSweepResult> {
    return this.expireAndPurge(tombstoneTtlMs, nowMs);
  }

  /** Limited to one owner's workspaces when `owner` is set. */
  private expireAndPurge(tombstoneTtlMs: number, nowMs: number, owner?: string): WorkspaceSweepResult {
    const result: WorkspaceSweepResult = { expired: 0, purgedTombstones: 0, expiredSnapshotIds: [] };
    for (const [id, record] of this.workspaces) {
      if (owner !== undefined && record.owner !== owner) continue;
      if (isWorkspaceExpiredAt(record, nowMs)) {
        if (record.latestSnapshot) result.expiredSnapshotIds.push(record.latestSnapshot.patchRef.id);
        this.workspaces.set(id, toTombstone(record, 'expired', tombstoneTtlMs, nowMs));
        result.expired += 1;
      } else if (isTombstonePurgeableAt(record, nowMs)) {
        this.workspaces.delete(id);
        result.purgedTombstones += 1;
      }
    }
    return result;
  }
}

export function createMemoryOrchestratorStores(
  options: { now?: () => number; patchStore?: PatchStoreOptions } = {},
): OrchestratorStores {
  const now = options.now ?? Date.now;
  const patches = new PatchStore({ now, ...options.patchStore });
  const runs = new MemoryRunStore(now);
  const repoGrants = new MemoryRepoGrantStore(now);
  const bundleDownloads = new MemoryBundleDownloadStore(now);
  runs.onExtended((runId, expiresAt) => {
    repoGrants.alignExpiry(runId, expiresAt);
    bundleDownloads.alignExpiry(runId, expiresAt);
  });
  const stores = {
    runKeys: new MemoryRunKeyStore(now),
    patches,
    jtis: new MemoryJtiStore(now),
    mcpRuns: new MemoryMcpRunStore(now),
    mcpCalls: new MemoryMcpCallLogStore(now),
    runs,
    repoGrants,
    bundleDownloads,
    workspaces: new MemoryWorkspaceStore(now),
  };
  const sweepPatches = async (nowMs: number) => (await patches.sweep(undefined, nowMs)).length;
  return {
    kind: 'memory',
    ...stores,
    sweepExpired: (nowMs = now()) => sweepStores(stores, sweepPatches, nowMs),
    async close() {},
  };
}
