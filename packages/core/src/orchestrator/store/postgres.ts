import { randomBytes } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import type { PatchRef } from '../../domain/shared/constants';
import {
  DEFAULT_WORKSPACE_TOMBSTONE_DAYS,
  WorkspaceError,
  isWorkspaceId,
  type WorkspaceLease,
  type WorkspaceRecord,
  type WorkspaceSnapshotMeta,
  type WorkspaceStatus,
} from '../../workspaceTypes';
import {
  checkPatchRef,
  configuredMaxPatchBytes,
  isPatchId,
  newPatchRef,
  verifyPatchBytes,
  type PatchReadOptions,
  type PatchSaveOptions,
} from '../patchStore';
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
  PatchStoreBackend,
  ReleaseWorkspaceLeaseStoreInput,
  RepoGrantDraft,
  RepoGrantRecord,
  RepoGrantRequester,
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
import { limitRejection } from '../mcp/limits';
import { MCP_CALL_RETENTION_MS } from './types';

const DEFAULT_PATCH_TTL_MS = 24 * 3600_000;
const DEFAULT_SWEEP_INTERVAL_MS = 15 * 60_000;
const DEFAULT_TOMBSTONE_TTL_MS = DEFAULT_WORKSPACE_TOMBSTONE_DAYS * 24 * 3600_000;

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

        CREATE TABLE IF NOT EXISTS orchestrator_runs (
          run_id TEXT PRIMARY KEY,
          trigger TEXT NOT NULL,
          initiator TEXT,
          verified BOOLEAN NOT NULL,
          upstreams JSONB NOT NULL,
          max_tokens INTEGER NOT NULL,
          used_tokens INTEGER NOT NULL DEFAULT 0,
          accumulated_key TEXT,
          waiting BOOLEAN NOT NULL DEFAULT FALSE,
          wait_reason TEXT,
          expires_at TIMESTAMPTZ NOT NULL,
          extra JSONB NOT NULL DEFAULT '{}'::jsonb
        );
        CREATE INDEX IF NOT EXISTS idx_orchestrator_runs_expires_at
          ON orchestrator_runs (expires_at);

        CREATE TABLE IF NOT EXISTS orchestrator_repo_grants (
          id BIGSERIAL PRIMARY KEY,
          run_id TEXT NOT NULL,
          repo TEXT NOT NULL,
          branch TEXT NOT NULL,
          requester TEXT NOT NULL,
          initiator TEXT,
          approver TEXT NOT NULL,
          decision TEXT NOT NULL,
          reason TEXT,
          created_at TIMESTAMPTZ NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_orchestrator_repo_grants_run_id
          ON orchestrator_repo_grants (run_id);
        CREATE INDEX IF NOT EXISTS idx_orchestrator_repo_grants_expires_at
          ON orchestrator_repo_grants (expires_at);

        CREATE TABLE IF NOT EXISTS orchestrator_bundle_downloads (
          id BIGSERIAL PRIMARY KEY,
          run_id TEXT NOT NULL,
          repo TEXT NOT NULL,
          branch TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_orchestrator_bundle_downloads_run_id
          ON orchestrator_bundle_downloads (run_id);
        CREATE INDEX IF NOT EXISTS idx_orchestrator_bundle_downloads_expires_at
          ON orchestrator_bundle_downloads (expires_at);

        CREATE TABLE IF NOT EXISTS orchestrator_workspaces (
          id TEXT PRIMARY KEY,
          owner TEXT NOT NULL,
          status TEXT NOT NULL,
          repo TEXT,
          base_branch TEXT,
          created_at TIMESTAMPTZ NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL,
          last_activity_at TIMESTAMPTZ NOT NULL,
          idle_expires_at TIMESTAMPTZ NOT NULL,
          hard_expires_at TIMESTAMPTZ NOT NULL,
          tombstone_until TIMESTAMPTZ,
          lease JSONB,
          latest_snapshot JSONB
        );
        CREATE INDEX IF NOT EXISTS idx_orchestrator_workspaces_owner
          ON orchestrator_workspaces (owner);
        CREATE INDEX IF NOT EXISTS idx_orchestrator_workspaces_status_expiry
          ON orchestrator_workspaces (status, idle_expires_at, hard_expires_at);
        CREATE INDEX IF NOT EXISTS idx_orchestrator_workspaces_tombstone
          ON orchestrator_workspaces (tombstone_until);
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

  async revoke(runId: string): Promise<{ used: number; key: string } | undefined> {
    const res = await this.pool.query(
      `UPDATE orchestrator_run_keys
       SET revoked = TRUE
       WHERE run_id = $1
       RETURNING used, key`,
      [runId],
    );
    const row = res.rows[0];
    return row && { used: row.used, key: row.key };
  }
}

export class PostgresPatchStore extends ExpiringTableStore implements PatchStoreBackend {
  readonly maxBytes = configuredMaxPatchBytes();
  private readonly patchTtlMs: number;

  constructor(pool: Pool, options: { patchTtlMs?: number; now?: () => number } = {}) {
    super(pool, 'orchestrator_patches', options.now ?? Date.now);
    this.patchTtlMs = options.patchTtlMs ?? DEFAULT_PATCH_TTL_MS;
  }

  async save(data: Buffer, options?: PatchSaveOptions): Promise<PatchRef> {
    const ref = newPatchRef(data, options?.maxBytes ?? this.maxBytes, options);
    const expiresAt = new Date(this.now() + (options?.ttlMs ?? this.patchTtlMs));
    await this.pool.query(
      `INSERT INTO orchestrator_patches (id, data, bytes, sha256, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [ref.id, data, ref.bytes, ref.sha256, expiresAt],
    );
    return ref;
  }

  async readVerified(ref: PatchRef, options?: PatchReadOptions): Promise<Buffer> {
    checkPatchRef(ref, options?.maxBytes ?? this.maxBytes);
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

function asStringRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function runFromRow(row: {
  run_id: string;
  trigger: string;
  initiator: string | null;
  verified: boolean;
  upstreams: unknown;
  max_tokens: number;
  used_tokens: number;
  accumulated_key: string | null;
  waiting: boolean;
  wait_reason: string | null;
  expires_at: Date;
  extra: unknown;
}): RunRecord {
  const trigger = row.trigger === 'user' || row.trigger === 'model' ? row.trigger : 'automatic';
  const upstreams = Array.isArray(row.upstreams)
    ? row.upstreams.filter((name): name is string => typeof name === 'string')
    : [];
  return {
    runId: row.run_id,
    trigger,
    initiator: row.initiator,
    verified: row.verified,
    upstreams,
    maxTokens: row.max_tokens,
    usedTokens: row.used_tokens,
    accumulatedKey: row.accumulated_key,
    waiting: row.waiting,
    waitReason: row.wait_reason,
    expiresAt: row.expires_at.getTime(),
    extra: asStringRecord(row.extra),
  };
}

const RUN_SELECT = `SELECT run_id, trigger, initiator, verified, upstreams, max_tokens, used_tokens,
         accumulated_key, waiting, wait_reason, expires_at, extra
       FROM orchestrator_runs`;

export class PostgresRunStore extends ExpiringTableStore implements RunStore {
  constructor(pool: Pool, now: () => number = Date.now) {
    super(pool, 'orchestrator_runs', now);
  }

  async register(input: RunRegister): Promise<RunRecord> {
    const expiresAt = new Date(this.now() + input.ttlMs);
    await this.pool.query(
      `INSERT INTO orchestrator_runs
         (run_id, trigger, initiator, verified, upstreams, max_tokens, used_tokens, accumulated_key,
          waiting, wait_reason, expires_at, extra)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, 0, NULL, FALSE, NULL, $7, '{}'::jsonb)
       ON CONFLICT (run_id) DO NOTHING`,
      [
        input.runId,
        input.trigger,
        input.initiator,
        input.verified,
        JSON.stringify([...input.upstreams]),
        input.maxTokens,
        expiresAt,
      ],
    );
    const found = await this.find(input.runId, { includeExpired: true });
    if (!found) throw new Error(`run ${input.runId} was not stored`);
    return found;
  }

  async find(runId: string, options?: { includeExpired?: boolean }): Promise<RunRecord | undefined> {
    const res = options?.includeExpired
      ? await this.pool.query(`${RUN_SELECT} WHERE run_id = $1`, [runId])
      : await this.pool.query(`${RUN_SELECT} WHERE run_id = $1 AND expires_at > $2`, [runId, new Date(this.now())]);
    return res.rows[0] ? runFromRow(res.rows[0]) : undefined;
  }

  async extendExpiry(runId: string, ttlMs: number): Promise<void> {
    const next = new Date(this.now() + ttlMs);
    await this.pool.query(
      `UPDATE orchestrator_runs
       SET expires_at = GREATEST(expires_at, $2)
       WHERE run_id = $1`,
      [runId, next],
    );
    // A long wait must not sweep grants and downloads before the run itself.
    await this.pool.query(
      `UPDATE orchestrator_repo_grants
       SET expires_at = GREATEST(expires_at, $2)
       WHERE run_id = $1`,
      [runId, next],
    );
    await this.pool.query(
      `UPDATE orchestrator_bundle_downloads
       SET expires_at = GREATEST(expires_at, $2)
       WHERE run_id = $1`,
      [runId, next],
    );
  }

  async accumulateUsage(runId: string, key: string, used: number): Promise<{ usedTokens: number } | undefined> {
    const updated = await this.pool.query(
      `UPDATE orchestrator_runs
       SET used_tokens = used_tokens + $3,
           accumulated_key = $2
       WHERE run_id = $1
         AND (accumulated_key IS NULL OR accumulated_key IS DISTINCT FROM $2)
       RETURNING used_tokens`,
      [runId, key, used],
    );
    if (updated.rows[0]) return { usedTokens: updated.rows[0].used_tokens };
    const existing = await this.pool.query(`SELECT used_tokens FROM orchestrator_runs WHERE run_id = $1`, [runId]);
    return existing.rows[0] && { usedTokens: existing.rows[0].used_tokens };
  }

  async setWaiting(runId: string, waiting: RunWaitState | null): Promise<void> {
    if (waiting === null) {
      await this.pool.query(
        `UPDATE orchestrator_runs SET waiting = FALSE, wait_reason = NULL WHERE run_id = $1`,
        [runId],
      );
      return;
    }
    await this.pool.query(
      `UPDATE orchestrator_runs SET waiting = $2, wait_reason = $3 WHERE run_id = $1`,
      [runId, waiting.waiting, waiting.reason],
    );
  }

  async lockRun<T>(
    runId: string,
    fn: (record: RunRecord | undefined) => Promise<{ result: T; update?: RunLockUpdate }>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(`${RUN_SELECT} WHERE run_id = $1 FOR UPDATE`, [runId]);
      const record = res.rows[0] ? runFromRow(res.rows[0]) : undefined;
      const out = await fn(record);
      if (record && out.update) {
        const extra = out.update.extra ?? record.extra;
        const trigger = out.update.trigger ?? record.trigger;
        await client.query(`UPDATE orchestrator_runs SET extra = $2::jsonb, trigger = $3 WHERE run_id = $1`, [
          runId,
          JSON.stringify(extra),
          trigger,
        ]);
      }
      await client.query('COMMIT');
      return out.result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

function grantFromRow(row: {
  id: string | number;
  run_id: string;
  repo: string;
  branch: string;
  requester: string;
  initiator: string | null;
  approver: string;
  decision: string;
  reason: string | null;
  created_at: Date;
}): RepoGrantRecord {
  return {
    id: String(row.id),
    runId: row.run_id,
    repo: row.repo,
    branch: row.branch,
    requester: row.requester as RepoGrantRequester,
    initiator: row.initiator,
    approver: row.approver,
    decision: row.decision === 'rejected' ? 'rejected' : 'granted',
    reason: row.reason,
    createdAt: row.created_at.getTime(),
  };
}

export class PostgresRepoGrantStore extends ExpiringTableStore implements RepoGrantStore {
  constructor(pool: Pool, now: () => number = Date.now) {
    super(pool, 'orchestrator_repo_grants', now);
  }

  async record(input: RepoGrantDraft): Promise<RepoGrantRecord> {
    const res = await this.pool.query(
      `INSERT INTO orchestrator_repo_grants
         (run_id, repo, branch, requester, initiator, approver, decision, reason, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id, run_id, repo, branch, requester, initiator, approver, decision, reason, created_at`,
      [
        input.runId,
        input.repo,
        input.branch,
        input.requester,
        input.initiator,
        input.approver,
        input.decision,
        input.reason,
        new Date(this.now()),
        new Date(input.expiresAt),
      ],
    );
    return grantFromRow(res.rows[0]);
  }

  async listRepoGrantsByRun(runId: string): Promise<RepoGrantRecord[]> {
    const res = await this.pool.query(
      `SELECT id, run_id, repo, branch, requester, initiator, approver, decision, reason, created_at
       FROM orchestrator_repo_grants
       WHERE run_id = $1
       ORDER BY id`,
      [runId],
    );
    return res.rows.map(row => grantFromRow(row));
  }
}

export class PostgresBundleDownloadStore extends ExpiringTableStore implements BundleDownloadStore {
  constructor(pool: Pool, now: () => number = Date.now) {
    super(pool, 'orchestrator_bundle_downloads', now);
  }

  async record(input: { runId: string; repo: string; branch: string; expiresAt: number }): Promise<BundleDownloadRecord> {
    const res = await this.pool.query(
      `INSERT INTO orchestrator_bundle_downloads
         (run_id, repo, branch, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, run_id, repo, branch, created_at`,
      [input.runId, input.repo, input.branch, new Date(this.now()), new Date(input.expiresAt)],
    );
    const row = res.rows[0];
    return {
      id: String(row.id),
      runId: row.run_id,
      repo: row.repo,
      branch: row.branch,
      createdAt: row.created_at.getTime(),
    };
  }

  async listBundleDownloadsByRun(runId: string): Promise<BundleDownloadRecord[]> {
    const res = await this.pool.query(
      `SELECT id, run_id, repo, branch, created_at
       FROM orchestrator_bundle_downloads
       WHERE run_id = $1
       ORDER BY id`,
      [runId],
    );
    return res.rows.map(row => ({
      id: String(row.id),
      runId: row.run_id,
      repo: row.repo,
      branch: row.branch,
      createdAt: row.created_at.getTime(),
    }));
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

type WorkspaceRow = {
  id: string;
  owner: string;
  status: string;
  repo: string | null;
  base_branch: string | null;
  created_at: Date;
  updated_at: Date;
  last_activity_at: Date;
  idle_expires_at: Date;
  hard_expires_at: Date;
  tombstone_until: Date | null;
  lease: WorkspaceLease | null;
  latest_snapshot: WorkspaceSnapshotMeta | null;
};

function workspaceFromRow(row: WorkspaceRow): WorkspaceRecord {
  return {
    id: row.id,
    owner: row.owner,
    status: row.status as WorkspaceStatus,
    ...(row.repo ? { repo: row.repo } : {}),
    ...(row.base_branch ? { baseBranch: row.base_branch } : {}),
    createdAt: row.created_at.getTime(),
    updatedAt: row.updated_at.getTime(),
    lastActivityAt: row.last_activity_at.getTime(),
    idleExpiresAt: row.idle_expires_at.getTime(),
    hardExpiresAt: row.hard_expires_at.getTime(),
    ...(row.tombstone_until ? { tombstoneUntil: row.tombstone_until.getTime() } : {}),
    lease: row.lease ? { ...row.lease } : null,
    latestSnapshot: row.latest_snapshot
      ? { ...row.latest_snapshot, patchRef: { ...row.latest_snapshot.patchRef } }
      : null,
  };
}

function isPgWorkspaceExpiredAt(record: WorkspaceRecord, nowMs: number): boolean {
  if (record.status !== 'active') return false;
  if (nowMs >= record.hardExpiresAt) return true;
  const hasLiveLease = record.lease !== null && record.lease.expiresAt > nowMs;
  return !hasLiveLease && nowMs >= record.idleExpiresAt;
}

export class PostgresWorkspaceStore implements WorkspaceStore {
  constructor(
    private readonly pool: Pool,
    private readonly now: () => number = Date.now,
  ) {}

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

    const res = await this.pool.query<WorkspaceRow>(
      `INSERT INTO orchestrator_workspaces (
         id, owner, status, repo, base_branch,
         created_at, updated_at, last_activity_at,
         idle_expires_at, hard_expires_at, tombstone_until,
         lease, latest_snapshot
       )
       VALUES ($1, $2, 'active', $3, $4, $5, $5, $5, $6, $7, NULL, $8::jsonb, NULL)
       RETURNING *`,
      [
        id,
        owner,
        input.repo ?? null,
        input.baseBranch ?? null,
        new Date(nowMs),
        new Date(idleExpiresAt),
        new Date(hardExpiresAt),
        lease ? JSON.stringify(lease) : null,
      ],
    );
    const workspace = workspaceFromRow(res.rows[0]);
    return { workspace, ...(lease ? { lease: { ...lease } } : {}) };
  }

  async inspect(
    workspaceId: string,
    owner: string,
    tombstoneTtlMs = DEFAULT_TOMBSTONE_TTL_MS,
  ): Promise<WorkspaceRecord> {
    if (!isWorkspaceId(workspaceId)) {
      throw new WorkspaceError('workspace_not_found', `workspace ${workspaceId} not found`);
    }
    return this.withRowLock(workspaceId, owner, tombstoneTtlMs, async (_client, record) => ({
      value: record,
    }));
  }

  async listByOwner(
    owner: string,
    options: { includeTombstones?: boolean; tombstoneTtlMs?: number } = {},
  ): Promise<WorkspaceRecord[]> {
    const nowMs = this.now();
    const tombstoneTtlMs = options.tombstoneTtlMs ?? DEFAULT_TOMBSTONE_TTL_MS;
    await this.sweepWorkspaces(tombstoneTtlMs, nowMs);
    const res = await this.pool.query<WorkspaceRow>(
      options.includeTombstones
        ? `SELECT * FROM orchestrator_workspaces
           WHERE owner = $1
             AND (status = 'active' OR tombstone_until IS NULL OR tombstone_until > $2)
           ORDER BY last_activity_at DESC`
        : `SELECT * FROM orchestrator_workspaces
           WHERE owner = $1 AND status = 'active'
           ORDER BY last_activity_at DESC`,
      options.includeTombstones ? [owner, new Date(nowMs)] : [owner],
    );
    return res.rows.map(workspaceFromRow);
  }

  async claimLease(
    input: ClaimWorkspaceLeaseStoreInput,
  ): Promise<{ workspace: WorkspaceRecord; lease: WorkspaceLease }> {
    if (!isWorkspaceId(input.workspaceId)) {
      throw new WorkspaceError('workspace_not_found', `workspace ${input.workspaceId} not found`);
    }
    return this.withRowLock(input.workspaceId, input.owner, input.tombstoneTtlMs, async (client, record, nowMs) => {
      if (record.status === 'expired') {
        return { error: new WorkspaceError('workspace_expired', `workspace ${input.workspaceId} has expired`) };
      }
      if (record.status === 'destroyed') {
        return { error: new WorkspaceError('workspace_destroyed', `workspace ${input.workspaceId} has been destroyed`) };
      }
      const current = record.lease;
      let nextLease: WorkspaceLease;
      if (current && current.expiresAt > nowMs) {
        if (current.holder !== input.holder) {
          return {
            error: new WorkspaceError(
              'workspace_busy',
              `workspace ${input.workspaceId} is currently leased by another execution`,
            ),
          };
        }
        nextLease = {
          ...current,
          expiresAt: Math.min(nowMs + input.leaseTtlMs, record.hardExpiresAt),
          heartbeatAt: nowMs,
          ...(input.sandboxQueue ? { sandboxQueue: input.sandboxQueue } : {}),
          ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
        };
      } else {
        nextLease = {
          leaseId: `lease-${randomBytes(16).toString('hex')}`,
          holder: input.holder,
          expiresAt: Math.min(nowMs + input.leaseTtlMs, record.hardExpiresAt),
          heartbeatAt: nowMs,
          ...(input.sandboxQueue ? { sandboxQueue: input.sandboxQueue } : {}),
          ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
        };
      }
      const nextIdle = Math.min(nowMs + input.idleTtlMs, record.hardExpiresAt);
      const updated = await client.query<WorkspaceRow>(
        `UPDATE orchestrator_workspaces
         SET lease = $2::jsonb,
             last_activity_at = $3,
             updated_at = $3,
             idle_expires_at = $4
         WHERE id = $1
         RETURNING *`,
        [input.workspaceId, JSON.stringify(nextLease), new Date(nowMs), new Date(nextIdle)],
      );
      return { value: { workspace: workspaceFromRow(updated.rows[0]), lease: { ...nextLease } } };
    });
  }

  async verifyLease(
    input: VerifyWorkspaceLeaseStoreInput,
  ): Promise<{ workspace: WorkspaceRecord; lease: WorkspaceLease }> {
    if (!isWorkspaceId(input.workspaceId)) {
      throw new WorkspaceError('workspace_not_found', `workspace ${input.workspaceId} not found`);
    }
    return this.withRowLock(input.workspaceId, input.owner, input.tombstoneTtlMs, async (_client, record, nowMs) => {
      if (record.status === 'expired') {
        return { error: new WorkspaceError('workspace_expired', `workspace ${input.workspaceId} has expired`) };
      }
      if (record.status === 'destroyed') {
        return { error: new WorkspaceError('workspace_destroyed', `workspace ${input.workspaceId} has been destroyed`) };
      }
      if (!record.lease || record.lease.leaseId !== input.leaseId || record.lease.expiresAt <= nowMs) {
        return {
          error: new WorkspaceError(
            'workspace_lease_lost',
            `lease ${input.leaseId} on workspace ${input.workspaceId} is missing or expired`,
          ),
        };
      }
      if (
        input.expectedWorktreePath !== undefined &&
        record.lease.worktreePath !== input.expectedWorktreePath
      ) {
        return {
          error: new WorkspaceError(
            'workspace_lease_lost',
            `worktree path does not match active lease binding on workspace ${input.workspaceId}`,
          ),
        };
      }
      if (
        input.expectedSandboxQueue !== undefined &&
        record.lease.sandboxQueue !== input.expectedSandboxQueue
      ) {
        return {
          error: new WorkspaceError(
            'workspace_lease_lost',
            `sandbox queue does not match active lease binding on workspace ${input.workspaceId}`,
          ),
        };
      }
      return { value: { workspace: record, lease: { ...record.lease } } };
    });
  }

  async heartbeatLease(input: HeartbeatWorkspaceLeaseStoreInput): Promise<WorkspaceLease> {
    if (!isWorkspaceId(input.workspaceId)) {
      throw new WorkspaceError('workspace_not_found', `workspace ${input.workspaceId} not found`);
    }
    return this.withRowLock(input.workspaceId, input.owner, input.tombstoneTtlMs, async (client, record, nowMs) => {
      if (record.status === 'expired') {
        return { error: new WorkspaceError('workspace_expired', `workspace ${input.workspaceId} has expired`) };
      }
      if (record.status === 'destroyed') {
        return { error: new WorkspaceError('workspace_destroyed', `workspace ${input.workspaceId} has been destroyed`) };
      }
      if (!record.lease || record.lease.leaseId !== input.leaseId || record.lease.expiresAt <= nowMs) {
        return {
          error: new WorkspaceError(
            'workspace_lease_lost',
            `lease ${input.leaseId} on workspace ${input.workspaceId} is missing or expired`,
          ),
        };
      }
      const next: WorkspaceLease = {
        ...record.lease,
        expiresAt: Math.min(nowMs + input.leaseTtlMs, record.hardExpiresAt),
        heartbeatAt: nowMs,
        ...(input.sandboxQueue !== undefined ? { sandboxQueue: input.sandboxQueue } : {}),
        ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
      };
      const nextIdle = Math.min(nowMs + input.idleTtlMs, record.hardExpiresAt);
      await client.query(
        `UPDATE orchestrator_workspaces
         SET lease = $2::jsonb,
             last_activity_at = $3,
             updated_at = $3,
             idle_expires_at = $4
         WHERE id = $1`,
        [input.workspaceId, JSON.stringify(next), new Date(nowMs), new Date(nextIdle)],
      );
      return { value: { ...next } };
    });
  }

  async saveSnapshot(
    input: SaveWorkspaceSnapshotStoreInput,
  ): Promise<{ workspace: WorkspaceRecord; previousSnapshotId?: string }> {
    if (!isWorkspaceId(input.workspaceId)) {
      throw new WorkspaceError('workspace_not_found', `workspace ${input.workspaceId} not found`);
    }
    return this.withRowLock(
      input.workspaceId,
      input.owner,
      DEFAULT_TOMBSTONE_TTL_MS,
      async (client, record, nowMs) => {
        if (record.status === 'expired') {
          return { error: new WorkspaceError('workspace_expired', `workspace ${input.workspaceId} has expired`) };
        }
        if (record.status === 'destroyed') {
          return { error: new WorkspaceError('workspace_destroyed', `workspace ${input.workspaceId} has been destroyed`) };
        }
        if (!record.lease || record.lease.leaseId !== input.leaseId || record.lease.expiresAt <= nowMs) {
          return {
            error: new WorkspaceError(
              'workspace_lease_lost',
              `lease ${input.leaseId} on workspace ${input.workspaceId} is missing or expired`,
            ),
          };
        }
        const previousSnapshotId = record.latestSnapshot?.patchRef.id;
        const nextRepo = input.repo !== undefined ? input.repo : (record.repo ?? null);
        const nextBranch = input.baseBranch !== undefined ? input.baseBranch : (record.baseBranch ?? null);
        const updated = await client.query<WorkspaceRow>(
          `UPDATE orchestrator_workspaces
           SET latest_snapshot = $2::jsonb,
               repo = $3,
               base_branch = $4,
               last_activity_at = $5,
               updated_at = $5
           WHERE id = $1
           RETURNING *`,
          [input.workspaceId, JSON.stringify(input.snapshot), nextRepo, nextBranch, new Date(nowMs)],
        );
        return {
          value: {
            workspace: workspaceFromRow(updated.rows[0]),
            ...(previousSnapshotId && previousSnapshotId !== input.snapshot.patchRef.id
              ? { previousSnapshotId }
              : {}),
          },
        };
      },
    );
  }

  async releaseLease(input: ReleaseWorkspaceLeaseStoreInput): Promise<WorkspaceRecord> {
    if (!isWorkspaceId(input.workspaceId)) {
      throw new WorkspaceError('workspace_not_found', `workspace ${input.workspaceId} not found`);
    }
    return this.withRowLock(
      input.workspaceId,
      input.owner,
      DEFAULT_TOMBSTONE_TTL_MS,
      async (client, record, nowMs) => {
        if (!record.lease) return { value: record };
        if (record.lease.leaseId !== input.leaseId && record.lease.expiresAt > nowMs) {
          return {
            error: new WorkspaceError(
              'workspace_lease_lost',
              `lease ${input.leaseId} does not match current lease on workspace ${input.workspaceId}`,
            ),
          };
        }
        const nextIdle =
          record.status === 'active' ? Math.min(nowMs + input.idleTtlMs, record.hardExpiresAt) : record.idleExpiresAt;
        const updated = await client.query<WorkspaceRow>(
          `UPDATE orchestrator_workspaces
           SET lease = NULL,
               last_activity_at = $2,
               updated_at = $2,
               idle_expires_at = $3
           WHERE id = $1
           RETURNING *`,
          [input.workspaceId, new Date(nowMs), new Date(nextIdle)],
        );
        return { value: workspaceFromRow(updated.rows[0]) };
      },
    );
  }

  async destroy(
    input: DestroyWorkspaceStoreInput,
  ): Promise<{ workspace: WorkspaceRecord; removedSnapshotId?: string }> {
    if (!isWorkspaceId(input.workspaceId)) {
      throw new WorkspaceError('workspace_not_found', `workspace ${input.workspaceId} not found`);
    }
    return this.withRowLock(input.workspaceId, input.owner, input.tombstoneTtlMs, async (client, record, nowMs) => {
      if (record.status === 'destroyed') {
        return { value: { workspace: record } };
      }
      if (record.status === 'active' && record.lease && record.lease.expiresAt > nowMs && !input.force) {
        return {
          error: new WorkspaceError(
            'workspace_busy',
            `workspace ${input.workspaceId} is currently in use and cannot be destroyed`,
          ),
        };
      }
      const removedSnapshotId = record.latestSnapshot?.patchRef.id;
      const tombstoneUntil = new Date(nowMs + input.tombstoneTtlMs);
      const updated = await client.query<WorkspaceRow>(
        `UPDATE orchestrator_workspaces
         SET status = 'destroyed',
             lease = NULL,
             latest_snapshot = NULL,
             updated_at = $2,
             tombstone_until = $3
         WHERE id = $1
         RETURNING *`,
        [input.workspaceId, new Date(nowMs), tombstoneUntil],
      );
      return {
        value: {
          workspace: workspaceFromRow(updated.rows[0]),
          ...(removedSnapshotId ? { removedSnapshotId } : {}),
        },
      };
    });
  }

  async sweepWorkspaces(tombstoneTtlMs: number, nowMs = this.now()): Promise<WorkspaceSweepResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const nowDate = new Date(nowMs);
      const tombstoneUntil = new Date(nowMs + tombstoneTtlMs);

      // Select active workspaces that are past hardExpiresAt or past idleExpiresAt without a live lease.
      const candidates = await client.query<WorkspaceRow>(
        `SELECT * FROM orchestrator_workspaces
         WHERE status = 'active'
           AND (hard_expires_at <= $1 OR idle_expires_at <= $1)
         FOR UPDATE`,
        [nowDate],
      );
      const expiredIds: string[] = [];
      const expiredSnapshotIds: string[] = [];
      for (const row of candidates.rows) {
        const record = workspaceFromRow(row);
        if (!isPgWorkspaceExpiredAt(record, nowMs)) continue;
        expiredIds.push(record.id);
        if (record.latestSnapshot) expiredSnapshotIds.push(record.latestSnapshot.patchRef.id);
      }
      if (expiredIds.length > 0) {
        await client.query(
          `UPDATE orchestrator_workspaces
           SET status = 'expired',
               lease = NULL,
               latest_snapshot = NULL,
               updated_at = $2,
               tombstone_until = $3
           WHERE id = ANY($1::text[])`,
          [expiredIds, nowDate, tombstoneUntil],
        );
      }

      const purged = await client.query(
        `DELETE FROM orchestrator_workspaces
         WHERE status IN ('expired', 'destroyed')
           AND tombstone_until IS NOT NULL
           AND tombstone_until <= $1`,
        [nowDate],
      );
      await client.query('COMMIT');
      return {
        expired: expiredIds.length,
        purgedTombstones: purged.rowCount ?? 0,
        expiredSnapshotIds,
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    const res = await this.sweepWorkspaces(DEFAULT_TOMBSTONE_TTL_MS, nowMs);
    return res.expired + res.purgedTombstones;
  }

  /**
   * Serializes access to one workspace row with `SELECT ... FOR UPDATE`, applies
   * any lazy expiry or tombstone purge transition, and commits transitions even
   * when returning a domain `WorkspaceError` (such as `workspace_expired`).
   */
  private async withRowLock<T>(
    workspaceId: string,
    owner: string,
    tombstoneTtlMs: number,
    fn: (
      client: PoolClient,
      record: WorkspaceRecord,
      nowMs: number,
    ) => Promise<{ value: T; error?: never } | { value?: never; error: WorkspaceError }>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const nowMs = this.now();
      const res = await client.query<WorkspaceRow>(
        `SELECT * FROM orchestrator_workspaces WHERE id = $1 FOR UPDATE`,
        [workspaceId],
      );
      const row = res.rows[0];
      if (!row || row.owner !== owner) {
        await client.query('COMMIT');
        throw new WorkspaceError('workspace_not_found', `workspace ${workspaceId} not found`);
      }
      let record = workspaceFromRow(row);
      if (record.status === 'active' && isPgWorkspaceExpiredAt(record, nowMs)) {
        const updated = await client.query<WorkspaceRow>(
          `UPDATE orchestrator_workspaces
           SET status = 'expired',
               lease = NULL,
               latest_snapshot = NULL,
               updated_at = $2,
               tombstone_until = $3
           WHERE id = $1
           RETURNING *`,
          [workspaceId, new Date(nowMs), new Date(nowMs + tombstoneTtlMs)],
        );
        record = workspaceFromRow(updated.rows[0]);
      } else if (
        record.status !== 'active' &&
        record.tombstoneUntil !== undefined &&
        record.tombstoneUntil <= nowMs
      ) {
        await client.query(`DELETE FROM orchestrator_workspaces WHERE id = $1`, [workspaceId]);
        await client.query('COMMIT');
        throw new WorkspaceError('workspace_not_found', `workspace ${workspaceId} not found`);
      }

      const outcome = await fn(client, record, nowMs);
      await client.query('COMMIT');
      if (outcome.error) throw outcome.error;
      return outcome.value as T;
    } catch (error) {
      if (!(error instanceof WorkspaceError)) {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw error;
    } finally {
      client.release();
    }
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
  const runs = new PostgresRunStore(pool, now);
  const repoGrants = new PostgresRepoGrantStore(pool, now);
  const bundleDownloads = new PostgresBundleDownloadStore(pool, now);
  const workspaces = new PostgresWorkspaceStore(pool, now);

  const sweepExpired = async (nowMs = now()) => {
    const wsSweep = await workspaces.sweepWorkspaces(DEFAULT_TOMBSTONE_TTL_MS, nowMs);
    await Promise.all(wsSweep.expiredSnapshotIds.map(id => patches.remove(id).catch(() => {})));
    const [rk, p, j, mcp, calls, runRows, grants, downloads] = await Promise.all([
      runKeys.sweepExpired(nowMs),
      patches.sweepExpired(nowMs),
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
    runs,
    repoGrants,
    bundleDownloads,
    workspaces,
    sweepExpired,
    async close() {
      if (timer) clearInterval(timer);
      await pool.end();
    },
  };
}
