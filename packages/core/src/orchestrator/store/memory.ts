import { randomBytes, timingSafeEqual } from 'node:crypto';
import { PatchStore, type PatchStoreOptions } from '../patchStore';
import type { JtiStore, OrchestratorStores, RunKeyRecord, RunKeyStore } from './types';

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
    if (existing) {
      if (runKey && existing.runKey === runKey) {
        return true;
      }
      return false;
    }
    this.usedJtis.set(jti, { expiresAtMs, runKey });
    return true;
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    return dropExpired(this.usedJtis, entry => entry.expiresAtMs, nowMs);
  }
}

export function createMemoryOrchestratorStores(
  options: { now?: () => number; patchStore?: PatchStoreOptions } = {},
): OrchestratorStores {
  const now = options.now ?? Date.now;
  const runKeys = new MemoryRunKeyStore(now);
  const patches = new PatchStore(options.patchStore);
  const jtis = new MemoryJtiStore(now);

  return {
    kind: 'memory',
    runKeys,
    patches,
    jtis,
    async sweepExpired(nowMs = now()) {
      const [rk, p, j] = await Promise.all([
        runKeys.sweepExpired(nowMs),
        patches.sweep(undefined, nowMs).then(r => r.length),
        jtis.sweepExpired(nowMs),
      ]);
      return { runKeys: rk, patches: p, jtis: j };
    },
    async close() {},
  };
}
