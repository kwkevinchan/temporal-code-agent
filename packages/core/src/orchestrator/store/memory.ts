import { randomBytes, timingSafeEqual } from 'node:crypto';
import { callCountsTowardLimit, limitRejection } from '../mcp/limits';
import { PatchStore, type PatchStoreOptions } from '../patchStore';
import type {
  BundleDownloadRecord,
  BundleDownloadStore,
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

export function createMemoryOrchestratorStores(
  options: { now?: () => number; patchStore?: PatchStoreOptions } = {},
): OrchestratorStores {
  const now = options.now ?? Date.now;
  const runKeys = new MemoryRunKeyStore(now);
  const patches = new PatchStore(options.patchStore);
  const jtis = new MemoryJtiStore(now);
  const mcpRuns = new MemoryMcpRunStore(now);
  const mcpCalls = new MemoryMcpCallLogStore(now);
  const runs = new MemoryRunStore(now);
  const repoGrants = new MemoryRepoGrantStore(now);
  const bundleDownloads = new MemoryBundleDownloadStore(now);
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
    async sweepExpired(nowMs = now()) {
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
      };
    },
    async close() {},
  };
}
