import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import type { PatchRef } from '../../config';
import {
  checkPatchRef,
  configuredMaxPatchBytes,
  isPatchId,
  newPatchRef,
  verifyPatchBytes,
} from '../patchStore';
import type { JtiStore, OrchestratorStores, PatchStoreBackend, RunKeyRecord, RunKeyStore } from './types';

const DEFAULT_PATCH_TTL_MS = 24 * 3600_000;
const DEFAULT_SWEEP_INTERVAL_MS = 15 * 60_000;

export type PostgresStoreOptions = {
  databaseUrl: string;
  patchTtlMs?: number;
  sweepIntervalMs?: number;
  now?: () => number;
};

type ExpiringTable = 'orchestrator_run_keys' | 'orchestrator_patches' | 'orchestrator_used_jtis';

async function sweepExpiredRows(pool: Pool, table: ExpiringTable, nowMs: number): Promise<number> {
  const result = await pool.query(`DELETE FROM ${table} WHERE expires_at <= $1`, [new Date(nowMs)]);
  return result.rowCount ?? 0;
}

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
    const res = await this.pool.query(
      `SELECT run_id, key, expires_at, max_tokens, used, revoked
       FROM orchestrator_run_keys
       WHERE key = $1`,
      [key],
    );
    const row = res.rows[0];
    if (!row) return undefined;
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
    const res = await this.pool.query(
      `UPDATE orchestrator_run_keys
       SET used = used + $2
       WHERE run_id = $1
       RETURNING used, max_tokens`,
      [runId, tokens],
    );
    const row = res.rows[0];
    return row && { used: row.used, maxTokens: row.max_tokens };
  }

  async revoke(runId: string): Promise<{ used: number } | undefined> {
    const res = await this.pool.query(
      `UPDATE orchestrator_run_keys
       SET revoked = TRUE
       WHERE run_id = $1
       RETURNING used`,
      [runId],
    );
    const row = res.rows[0];
    return row && { used: row.used };
  }

  sweepExpired(nowMs = this.now()): Promise<number> {
    return sweepExpiredRows(this.pool, 'orchestrator_run_keys', nowMs);
  }
}

export class PostgresPatchStore implements PatchStoreBackend {
  readonly maxBytes = configuredMaxPatchBytes();
  private readonly patchTtlMs: number;
  private readonly now: () => number;

  constructor(
    private readonly pool: Pool,
    options: { patchTtlMs?: number; now?: () => number } = {},
  ) {
    this.patchTtlMs = options.patchTtlMs ?? DEFAULT_PATCH_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  async save(data: Buffer): Promise<PatchRef> {
    const ref = newPatchRef(data, this.maxBytes);
    const expiresAt = new Date(this.now() + this.patchTtlMs);
    await this.pool.query(
      `INSERT INTO orchestrator_patches (id, data, bytes, sha256, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [ref.id, data, ref.bytes, ref.sha256, expiresAt],
    );
    return ref;
  }

  async readVerified(ref: PatchRef): Promise<Buffer> {
    checkPatchRef(ref, this.maxBytes);
    const res = await this.pool.query(
      `SELECT data FROM orchestrator_patches WHERE id = $1 AND expires_at > $2`,
      [ref.id, new Date(this.now())],
    );
    const row = res.rows[0];
    if (!row) {
      const err = new Error(`patch ${ref.id} not found`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    verifyPatchBytes(row.data, ref);
    return row.data;
  }

  async remove(id: string): Promise<void> {
    if (!isPatchId(id)) return;
    await this.pool.query(`DELETE FROM orchestrator_patches WHERE id = $1`, [id]);
  }

  sweepExpired(nowMs = this.now()): Promise<number> {
    return sweepExpiredRows(this.pool, 'orchestrator_patches', nowMs);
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
    const inserted = await this.pool.query(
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
    const existing = await this.pool.query(
      `SELECT run_key FROM orchestrator_used_jtis WHERE jti = $1 AND expires_at > $2`,
      [jti, nowDate],
    );
    return existing.rows.length > 0 && existing.rows[0].run_key === runKey;
  }

  sweepExpired(nowMs = this.now()): Promise<number> {
    return sweepExpiredRows(this.pool, 'orchestrator_used_jtis', nowMs);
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
