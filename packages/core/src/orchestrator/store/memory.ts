import { randomBytes, timingSafeEqual } from 'node:crypto';
import { callCountsTowardLimit, limitRejection } from '../mcp/limits';
import { PatchStore, type PatchStoreOptions } from '../patchStore';
import type {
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
  RunKeyRecord,
  RunKeyStore,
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

  async revoke(runId: string): Promise<{ used: number } | undefined> {
    const run = this.runs.get(runId);
    if (!run) return undefined;
    run.revoked = true;
    return { used: run.used };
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

function copyRun(record: McpRunRecord): McpRunRecord {
  return { ...record, upstreams: [...record.upstreams] };
}

export class MemoryMcpRunStore implements McpRunStore {
  private readonly runs = new Map<string, McpRunRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  async register(input: McpRunRegister): Promise<McpRunRecord> {
    const existing = this.runs.get(input.runId);
    if (existing) return copyRun(existing);
    const record: McpRunRecord = {
      runId: input.runId,
      initiator: input.initiator,
      verified: input.verified,
      upstreams: [...input.upstreams],
      expiresAt: this.now() + input.ttlMs,
    };
    this.runs.set(input.runId, record);
    return copyRun(record);
  }

  async find(runId: string): Promise<McpRunRecord | undefined> {
    const record = this.runs.get(runId);
    if (!record || record.expiresAt <= this.now()) return undefined;
    return copyRun(record);
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    return dropExpired(this.runs, record => record.expiresAt, nowMs);
  }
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
    this.chains.set(
      runId,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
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

  return {
    kind: 'memory',
    runKeys,
    patches,
    jtis,
    mcpRuns,
    mcpCalls,
    async sweepExpired(nowMs = now()) {
      const [rk, p, j, runs, calls] = await Promise.all([
        runKeys.sweepExpired(nowMs),
        patches.sweep(undefined, nowMs).then(r => r.length),
        jtis.sweepExpired(nowMs),
        mcpRuns.sweepExpired(nowMs),
        mcpCalls.sweepExpired(nowMs),
      ]);
      return { runKeys: rk, patches: p, jtis: j, mcpRuns: runs, mcpCalls: calls };
    },
    async close() {},
  };
}
