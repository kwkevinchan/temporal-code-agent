import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Pool } from 'pg';
import type { PatchRef } from '../../config';
import { configuredMaxPatchBytes } from '../patchStore';
import type { JtiStore, OrchestratorStores, PatchStoreBackend, RunKeyRecord, RunKeyStore } from './types';

const PATCH_ID = /^patch-[a-f0-9]{32}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const DEFAULT_PATCH_TTL_MS = 24 * 3600_000;
const DEFAULT_SWEEP_INTERVAL_MS = 15 * 60_000;

export type PostgresStoreOptions = {
  databaseUrl: string;
  maxPatchBytes?: number;
  patchTtlMs?: number;
  sweepIntervalMs?: number;
  now?: () => number;
};

const SCHEMA_INIT_LOCK_ID = 724910823;

async function initSchema(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [SCHEMA_INIT_LOCK_ID]);
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS orchestrator_run_keys (
          run_id TEXT PRIMARY KEY,
          key TEXT UNIQUE NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL,
          max_tokens INTEGER NOT NULL,
          used INTEGER NOT NULL DEFAULT 0,
          revoked BOOLEAN NOT NULL DEFAULT FALSE
        );
        CREATE INDEX IF NOT EXISTS idx_orchestrator_run_keys_expires_at
          ON orchestrator_run_keys (expires_at);

        CREATE TABLE IF NOT EXISTS orchestrator_patches (
          id TEXT PRIMARY KEY,
          data BYTEA NOT NULL,
          bytes INTEGER NOT NULL,
          sha256 TEXT NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_orchestrator_patches_expires_at
          ON orchestrator_patches (expires_at);

        CREATE TABLE IF NOT EXISTS orchestrator_used_jtis (
          jti TEXT PRIMARY KEY,
          run_key TEXT NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_orchestrator_used_jtis_expires_at
          ON orchestrator_used_jtis (expires_at);
      `);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [SCHEMA_INIT_LOCK_ID]).catch(() => {});
    }
  } finally {
    client.release();
  }
}

export class PostgresRunKeyStore implements RunKeyStore {
  constructor(
    private readonly pool: Pool,
    private readonly now: () => number = Date.now,
  ) {}

  async issue(runId: string, ttlMs: number, maxTokens: number): Promise<string> {
    const key = `rk-${randomBytes(24).toString('base64url')}`;
    const expiresAt = new Date(this.now() + ttlMs);
    await this.pool.query(
      `INSERT INTO orchestrator_run_keys (run_id, key, expires_at, max_tokens, used, revoked)
       VALUES ($1, $2, $3, $4, 0, FALSE)
       ON CONFLICT (run_id) DO UPDATE
         SET key = EXCLUDED.key,
             expires_at = EXCLUDED.expires_at,
             max_tokens = EXCLUDED.max_tokens,
             used = 0,
             revoked = FALSE`,
      [runId, key, expiresAt, maxTokens],
    );
    return key;
  }

  async findByKey(key: string): Promise<RunKeyRecord | undefined> {
    if (!key) return undefined;
    const res = await this.pool.query<{
      run_id: string;
      key: string;
      expires_at: Date;
      max_tokens: number;
      used: number;
      revoked: boolean;
    }>(
      `SELECT run_id, key, expires_at, max_tokens, used, revoked
       FROM orchestrator_run_keys
       WHERE key = $1`,
      [key],
    );
    if (res.rows.length === 0) return undefined;
    const row = res.rows[0];
    const have = Buffer.from(row.key);
    const given = Buffer.from(key);
    if (have.length !== given.length || !timingSafeEqual(have, given)) {
      return undefined;
    }
    return {
      runId: row.run_id,
      key: row.key,
      expiresAt: row.expires_at.getTime(),
      maxTokens: row.max_tokens,
      used: row.used,
      revoked: row.revoked,
    };
  }

  async addUsage(runId: string, tokens: number): Promise<{ used: number; maxTokens: number } | undefined> {
    const res = await this.pool.query<{ used: number; max_tokens: number }>(
      `UPDATE orchestrator_run_keys
       SET used = used + $2
       WHERE run_id = $1
       RETURNING used, max_tokens`,
      [runId, tokens],
    );
    if (res.rows.length === 0) return undefined;
    return { used: res.rows[0].used, maxTokens: res.rows[0].max_tokens };
  }

  async revoke(runId: string): Promise<{ used: number } | undefined> {
    const res = await this.pool.query<{ used: number }>(
      `UPDATE orchestrator_run_keys
       SET revoked = TRUE
       WHERE run_id = $1
       RETURNING used`,
      [runId],
    );
    if (res.rows.length === 0) return undefined;
    return { used: res.rows[0].used };
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM orchestrator_run_keys WHERE expires_at <= $1`,
      [new Date(nowMs)],
    );
    return res.rowCount ?? 0;
  }
}

export class PostgresPatchStore implements PatchStoreBackend {
  readonly maxBytes: number;
  private readonly patchTtlMs: number;

  constructor(
    private readonly pool: Pool,
    options: { maxBytes?: number; patchTtlMs?: number; now?: () => number } = {},
  ) {
    this.maxBytes = options.maxBytes ?? configuredMaxPatchBytes();
    this.patchTtlMs = options.patchTtlMs ?? DEFAULT_PATCH_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  private readonly now: () => number;

  async save(data: Buffer): Promise<PatchRef> {
    if (data.byteLength === 0 || !data.toString('utf8').trim()) {
      throw new Error('empty patch');
    }
    if (data.byteLength > this.maxBytes) {
      throw new Error(`patch is larger than ${this.maxBytes} bytes`);
    }
    const sha256 = createHash('sha256').update(data).digest('hex');
    const id = `patch-${randomBytes(16).toString('hex')}`;
    const expiresAt = new Date(this.now() + this.patchTtlMs);
    await this.pool.query(
      `INSERT INTO orchestrator_patches (id, data, bytes, sha256, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, data, data.byteLength, sha256, expiresAt],
    );
    return { id, bytes: data.byteLength, sha256 };
  }

  async readVerified(ref: PatchRef): Promise<Buffer> {
    if (!ref || typeof ref !== 'object') throw new Error('missing patchRef');
    if (!PATCH_ID.test(ref.id)) throw new Error(`invalid patch id: ${ref.id}`);
    if (!SHA256_HEX.test(ref.sha256)) throw new Error('invalid patch sha256');
    if (!Number.isInteger(ref.bytes) || ref.bytes <= 0) throw new Error('invalid patch byte length');
    if (ref.bytes > this.maxBytes) {
      throw new Error(`patch is larger than ${this.maxBytes} bytes`);
    }
    const res = await this.pool.query<{ data: Buffer }>(
      `SELECT data FROM orchestrator_patches WHERE id = $1 AND expires_at > $2`,
      [ref.id, new Date(this.now())],
    );
    if (res.rows.length === 0) {
      const err = new Error(`patch ${ref.id} not found`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    const data = res.rows[0].data;
    if (data.byteLength !== ref.bytes) {
      throw new Error(`patch size mismatch: expected ${ref.bytes} bytes, got ${data.byteLength}`);
    }
    const actualSha256 = createHash('sha256').update(data).digest('hex');
    if (!timingSafeEqual(Buffer.from(actualSha256), Buffer.from(ref.sha256))) {
      throw new Error('patch sha256 mismatch');
    }
    return data;
  }

  async remove(id: string): Promise<void> {
    if (!PATCH_ID.test(id)) return;
    await this.pool.query(`DELETE FROM orchestrator_patches WHERE id = $1`, [id]);
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM orchestrator_patches WHERE expires_at <= $1`,
      [new Date(nowMs)],
    );
    return res.rowCount ?? 0;
  }
}

export class PostgresJtiStore implements JtiStore {
  constructor(
    private readonly pool: Pool,
    private readonly now: () => number = Date.now,
  ) {}

  async consume(jti: string, expiresAtMs: number, runKey: string): Promise<boolean> {
    const nowDate = new Date(this.now());
    const expiresDate = new Date(expiresAtMs);

    // Atomically insert; if an expired entry with the same jti exists, replace it.
    const inserted = await this.pool.query<{ run_key: string }>(
      `INSERT INTO orchestrator_used_jtis (jti, run_key, expires_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (jti) DO UPDATE
         SET run_key = EXCLUDED.run_key,
             expires_at = EXCLUDED.expires_at
         WHERE orchestrator_used_jtis.expires_at <= $4
       RETURNING run_key`,
      [jti, runKey, expiresDate, nowDate],
    );
    if (inserted.rows.length > 0) {
      return true;
    }

    // Already present and unexpired: allow idempotent retry only for the same non-empty runKey.
    if (!runKey) return false;
    const existing = await this.pool.query<{ run_key: string }>(
      `SELECT run_key FROM orchestrator_used_jtis WHERE jti = $1 AND expires_at > $2`,
      [jti, nowDate],
    );
    return existing.rows.length > 0 && existing.rows[0].run_key === runKey;
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM orchestrator_used_jtis WHERE expires_at <= $1`,
      [new Date(nowMs)],
    );
    return res.rowCount ?? 0;
  }
}

export async function createPostgresOrchestratorStores(
  options: PostgresStoreOptions,
): Promise<OrchestratorStores> {
  if (!options.databaseUrl?.trim()) {
    throw new Error('DATABASE_URL is required when ORCHESTRATOR_STORE=postgres');
  }
  const now = options.now ?? Date.now;
  const pool = new Pool({ connectionString: options.databaseUrl });
  // Prevent idle-client disconnect errors from crashing the orchestrator process.
  pool.on('error', err => console.error('orchestrator store pool error', err));
  await initSchema(pool);

  const runKeys = new PostgresRunKeyStore(pool, now);
  const patches = new PostgresPatchStore(pool, {
    maxBytes: options.maxPatchBytes,
    patchTtlMs: options.patchTtlMs,
    now,
  });
  const jtis = new PostgresJtiStore(pool, now);

  const sweepExpired = async (nowMs = now()) => {
    const [rk, p, j] = await Promise.all([
      runKeys.sweepExpired(nowMs),
      patches.sweepExpired(nowMs),
      jtis.sweepExpired(nowMs),
    ]);
    return { runKeys: rk, patches: p, jtis: j };
  };

  const intervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  const timer =
    intervalMs > 0
      ? setInterval(() => {
          sweepExpired().catch(err => console.error('orchestrator store sweep failed', err));
        }, intervalMs)
      : undefined;
  timer?.unref();

  return {
    kind: 'postgres',
    runKeys,
    patches,
    jtis,
    sweepExpired,
    async close() {
      if (timer) clearInterval(timer);
      await pool.end();
    },
  };
}
