import type { PatchRef } from '../../config';

export type RunKeyRecord = {
  runId: string;
  key: string;
  expiresAt: number;
  maxTokens: number;
  used: number;
  revoked: boolean;
};

/**
 * Backing store for per-run LLM proxy keys and token usage counters.
 * `addUsage` must be atomic across concurrent orchestrator replicas.
 */
export interface RunKeyStore {
  issue(runId: string, ttlMs: number, maxTokens: number): Promise<string>;
  findByKey(key: string): Promise<RunKeyRecord | undefined>;
  addUsage(runId: string, tokens: number): Promise<{ used: number; maxTokens: number } | undefined>;
  revoke(runId: string): Promise<{ used: number } | undefined>;
  sweepExpired?(nowMs?: number): Promise<number>;
}

/**
 * Backing store for out-of-history coder patches. Implementations enforce
 * size limits and SHA-256 verification on read.
 */
export interface PatchStoreBackend {
  readonly maxBytes: number;
  save(data: Buffer): Promise<PatchRef>;
  readVerified(ref: PatchRef): Promise<Buffer>;
  remove(id: string): Promise<void>;
  sweepExpired?(nowMs?: number): Promise<number>;
}

/**
 * Backing store for consumed grant `jti` values to prevent replay across
 * orchestrator restarts and replicas.
 */
export interface JtiStore {
  /**
   * Atomically records `jti` until `expiresAtMs`.
   * Returns `true` on first use (or idempotent retry with the same non-empty
   * `runKey`), and `false` if already consumed by another run before expiry.
   */
  consume(jti: string, expiresAtMs: number, runKey: string): Promise<boolean>;
  sweepExpired?(nowMs?: number): Promise<number>;
}

export type OrchestratorStores = {
  readonly kind: 'memory' | 'postgres';
  readonly runKeys: RunKeyStore;
  readonly patches: PatchStoreBackend;
  readonly jtis: JtiStore;
  sweepExpired(nowMs?: number): Promise<{ runKeys: number; patches: number; jtis: number }>;
  close(): Promise<void>;
};
