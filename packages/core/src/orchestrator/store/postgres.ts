import { randomBytes } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import type { PatchRef } from '../../config';
import {
  checkPatchRef,
  configuredMaxPatchBytes,
  isPatchId,
  newPatchRef,
  verifyPatchBytes,
} from '../patchStore';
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
  PatchStoreBackend,
  RunKeyRecord,
  RunKeyStore,
} from './types';
import { limitRejection } from '../mcp/limits';
import { MCP_CALL_RETENTION_MS } from './types';

const DEFAULT_PATCH_TTL_MS = 24 * 3600_000;
const DEFAULT_SWEEP_INTERVAL_MS = 15 * 60_000;

export type PostgresStoreOptions = {
  databaseUrl: string;
  patchTtlMs?: number;
  sweepIntervalMs?: number;
  now?: () => number;
};

/** Shared by the three stores: each owns one table with an `expires_at` column. */
abstract class ExpiringTableStore {
  constructor(
    protected readonly pool: Pool,
    private readonly table: string,
    protected readonly now: () => number,
  ) {}

  async sweepExpired(nowMs = this.now()): Promise<number> {
    const result = await this.pool.query(`DELETE FROM ${this.table} WHERE expires_at <= $1`, [new Date(nowMs)]);
    return result.rowCount ?? 0;
  }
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

        CREATE TABLE IF NOT EXISTS orchestrator_mcp_runs (
          run_id TEXT PRIMARY KEY,
          initiator TEXT,
          verified BOOLEAN NOT NULL,
          upstreams JSONB NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_orchestrator_mcp_runs_expires_at
          ON orchestrator_mcp_runs (expires_at);

        CREATE TABLE IF NOT EXISTS orchestrator_mcp_calls (
          id BIGSERIAL PRIMARY KEY,
          run_id TEXT NOT NULL,
          initiator TEXT,
          upstream TEXT,
          tool TEXT NOT NULL,
          params JSONB,
          result_count INTEGER NOT NULL,
          bytes INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL,
          outcome TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_orchestrator_mcp_calls_run_id
          ON orchestrator_mcp_calls (run_id);
        CREATE INDEX IF NOT EXISTS idx_orchestrator_mcp_calls_created_at
          ON orchestrator_mcp_calls (created_at);
      `);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [SCHEMA_INIT_LOCK_ID]).catch(() => {});
    }
  } finally {
    client.release();
  }
}

export class PostgresRunKeyStore extends ExpiringTableStore implements RunKeyStore {
  constructor(pool: Pool, now: () => number = Date.now) {
    super(pool, 'orchestrator_run_keys', now);
  }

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
}

export class PostgresPatchStore extends ExpiringTableStore implements PatchStoreBackend {
  readonly maxBytes = configuredMaxPatchBytes();
  private readonly patchTtlMs: number;

  constructor(pool: Pool, options: { patchTtlMs?: number; now?: () => number } = {}) {
    super(pool, 'orchestrator_patches', options.now ?? Date.now);
    this.patchTtlMs = options.patchTtlMs ?? DEFAULT_PATCH_TTL_MS;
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
}

export class PostgresJtiStore extends ExpiringTableStore implements JtiStore {
  constructor(pool: Pool, now: () => number = Date.now) {
    super(pool, 'orchestrator_used_jtis', now);
  }

  async consume(jti: string, expiresAtMs: number, runKey: string): Promise<boolean> {
    const nowDate = new Date(this.now());
    // Atomically insert; if an expired entry with the same jti exists, replace it.
    const inserted = await this.pool.query(
      `INSERT INTO orchestrator_used_jtis (jti, run_key, expires_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (jti) DO UPDATE
         SET run_key = EXCLUDED.run_key,
             expires_at = EXCLUDED.expires_at
         WHERE orchestrator_used_jtis.expires_at <= $4
       RETURNING run_key`,
      [jti, runKey, new Date(expiresAtMs), nowDate],
    );
    if (inserted.rows.length > 0) return true;

    // Already present and unexpired: allow idempotent retry only for the same non-empty runKey.
    if (!runKey) return false;
    const existing = await this.pool.query(
      `SELECT run_key FROM orchestrator_used_jtis WHERE jti = $1 AND expires_at > $2`,
      [jti, nowDate],
    );
    return existing.rows.length > 0 && existing.rows[0].run_key === runKey;
  }
}

const USAGE_SQL = `
  SELECT
    count(*) FILTER (
      WHERE outcome IN ('success', 'error', 'timeout', 'pending')
         OR (outcome = 'over_limit' AND bytes > 0)
    )::int AS calls,
    coalesce(sum(bytes) FILTER (
      WHERE outcome IN ('success', 'error', 'timeout', 'pending')
         OR (outcome = 'over_limit' AND bytes > 0)
    ), 0)::int AS bytes
  FROM orchestrator_mcp_calls
  WHERE run_id = $1 AND ($2::text IS NULL OR upstream = $2)
`;

function mcpRunFromRow(row: {
  run_id: string;
  initiator: string | null;
  verified: boolean;
  upstreams: unknown;
  expires_at: Date;
}): McpRunRecord {
  const upstreams = Array.isArray(row.upstreams) ? row.upstreams.filter((name): name is string => typeof name === 'string') : [];
  return {
    runId: row.run_id,
    initiator: row.initiator,
    verified: row.verified,
    upstreams,
    expiresAt: row.expires_at.getTime(),
  };
}

function mcpCallFromRow(row: {
  id: string | number;
  run_id: string;
  initiator: string | null;
  upstream: string | null;
  tool: string;
  params: unknown;
  result_count: number;
  bytes: number;
  duration_ms: number;
  outcome: McpCallLogRecord['outcome'];
  created_at: Date;
}): McpCallLogRecord {
  return {
    id: String(row.id),
    runId: row.run_id,
    initiator: row.initiator,
    upstream: row.upstream,
    tool: row.tool,
    params: row.params,
    resultCount: row.result_count,
    bytes: row.bytes,
    durationMs: row.duration_ms,
    outcome: row.outcome,
    createdAt: row.created_at.getTime(),
  };
}

export class PostgresMcpRunStore extends ExpiringTableStore implements McpRunStore {
  constructor(pool: Pool, now: () => number = Date.now) {
    super(pool, 'orchestrator_mcp_runs', now);
  }

  async register(input: McpRunRegister): Promise<McpRunRecord> {
    const expiresAt = new Date(this.now() + input.ttlMs);
    await this.pool.query(
      `INSERT INTO orchestrator_mcp_runs (run_id, initiator, verified, upstreams, expires_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       ON CONFLICT (run_id) DO NOTHING`,
      [input.runId, input.initiator, input.verified, JSON.stringify([...input.upstreams]), expiresAt],
    );
    const found = await this.findAny(input.runId);
    if (!found) throw new Error(`mcp run ${input.runId} was not stored`);
    return found;
  }

  async find(runId: string): Promise<McpRunRecord | undefined> {
    const res = await this.pool.query(
      `SELECT run_id, initiator, verified, upstreams, expires_at
       FROM orchestrator_mcp_runs
       WHERE run_id = $1 AND expires_at > $2`,
      [runId, new Date(this.now())],
    );
    return res.rows[0] ? mcpRunFromRow(res.rows[0]) : undefined;
  }

  private async findAny(runId: string): Promise<McpRunRecord | undefined> {
    const res = await this.pool.query(
      `SELECT run_id, initiator, verified, upstreams, expires_at
       FROM orchestrator_mcp_runs
       WHERE run_id = $1`,
      [runId],
    );
    return res.rows[0] ? mcpRunFromRow(res.rows[0]) : undefined;
  }
}

export class PostgresMcpCallLogStore implements McpCallLogStore {
  constructor(
    private readonly pool: Pool,
    private readonly now: () => number = Date.now,
  ) {}

  async append(entry: McpCallDraft): Promise<McpCallLogRecord> {
    const res = await this.pool.query(
      `INSERT INTO orchestrator_mcp_calls
         (run_id, initiator, upstream, tool, params, result_count, bytes, duration_ms, outcome, created_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10)
       RETURNING id, run_id, initiator, upstream, tool, params, result_count, bytes, duration_ms, outcome, created_at`,
      [
        entry.runId,
        entry.initiator,
        entry.upstream,
        entry.tool,
        JSON.stringify(entry.params ?? null),
        entry.resultCount,
        entry.bytes,
        entry.durationMs,
        entry.outcome,
        new Date(this.now()),
      ],
    );
    return mcpCallFromRow(res.rows[0]);
  }

  /**
   * One transaction per run. `hashtextextended` gives a bigint lock key.
   * The pending row is committed before the upstream call so another replica
   * blocks on the lock, then sees the reservation. Hash collisions only
   * serialize unrelated runs.
   */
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
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [args.runId]);
      const runUsage = await this.usageOn(client, args.runId);
      const upstreamUsage = args.upstream === null ? runUsage : await this.usageOn(client, args.runId, args.upstream);
      const rejection = limitRejection(runUsage, upstreamUsage, args);
      const over = rejection !== undefined;
      const res = await client.query(
        `INSERT INTO orchestrator_mcp_calls
           (run_id, initiator, upstream, tool, params, result_count, bytes, duration_ms, outcome, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, 0, 0, 0, $6, $7)
         RETURNING id`,
        [
          args.runId,
          args.initiator,
          args.upstream,
          args.tool,
          JSON.stringify(args.params ?? null),
          over ? 'over_limit' : 'pending',
          new Date(this.now()),
        ],
      );
      await client.query('COMMIT');
      if (rejection) return { ok: false, ...rejection };
      return { ok: true, id: String(res.rows[0].id) };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async finalize(
    id: string,
    patch: { outcome: McpCallDraft['outcome']; bytes: number; durationMs: number; resultCount: number },
  ): Promise<void> {
    const res = await this.pool.query(
      `UPDATE orchestrator_mcp_calls
       SET outcome = $2, bytes = $3, duration_ms = $4, result_count = $5
       WHERE id = $1`,
      [id, patch.outcome, patch.bytes, patch.durationMs, patch.resultCount],
    );
    if ((res.rowCount ?? 0) === 0) throw new Error(`mcp call ${id} not found`);
  }

  async usage(runId: string): Promise<McpCallUsage> {
    return this.usageOn(this.pool, runId);
  }

  async listByRun(runId: string): Promise<McpCallLogRecord[]> {
    const res = await this.pool.query(
      `SELECT id, run_id, initiator, upstream, tool, params, result_count, bytes, duration_ms, outcome, created_at
       FROM orchestrator_mcp_calls
       WHERE run_id = $1
       ORDER BY id`,
      [runId],
    );
    return res.rows.map(row => mcpCallFromRow(row));
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    const cutoff = new Date(nowMs - MCP_CALL_RETENTION_MS);
    const res = await this.pool.query(`DELETE FROM orchestrator_mcp_calls WHERE created_at <= $1`, [cutoff]);
    return res.rowCount ?? 0;
  }

  private async usageOn(queryable: Pool | PoolClient, runId: string, upstream?: string): Promise<McpCallUsage> {
    const res = await queryable.query(USAGE_SQL, [runId, upstream ?? null]);
    return { calls: Number(res.rows[0]?.calls ?? 0), bytes: Number(res.rows[0]?.bytes ?? 0) };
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
  const mcpRuns = new PostgresMcpRunStore(pool, now);
  const mcpCalls = new PostgresMcpCallLogStore(pool, now);

  const sweepExpired = async (nowMs = now()) => {
    const [rk, p, j, runs, calls] = await Promise.all([
      runKeys.sweepExpired(nowMs),
      patches.sweepExpired(nowMs),
      jtis.sweepExpired(nowMs),
      mcpRuns.sweepExpired(nowMs),
      mcpCalls.sweepExpired(nowMs),
    ]);
    return { runKeys: rk, patches: p, jtis: j, mcpRuns: runs, mcpCalls: calls };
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
    mcpRuns,
    mcpCalls,
    sweepExpired,
    async close() {
      if (timer) clearInterval(timer);
      await pool.end();
    },
  };
}
