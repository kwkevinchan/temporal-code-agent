import { randomBytes } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import type { PatchRef } from '../../domain/shared/constants';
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
  type PatchReadOptions,
  type PatchSaveOptions,
  type PatchStoreBackend,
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
} from '../../domain/ledger/ports';
import {
  asStringRecord,
  isJtiRetryAllowed,
  limitRejection,
  nextExtendedExpiry,
  normalizeRepoGrantDecision,
  normalizeRunTrigger,
  normalizeUpstreams,
} from '../../domain/ledger/rules';
import { readTokenDetail, type TokenDetail } from '../../domain/shared/tokenDetail';
import { sweepStores } from '../../domain/ledger/sweep';
import {
  checkPatchRef,
  configuredMaxPatchBytes,
  isPatchId,
  newPatchRef,
  verifyPatchBytes,
} from '../store-memory/filePatchStore';
import { PostgresWorkspaceStore } from './postgresWorkspaceStore';
import { initSchema } from './schema';
import { inTransaction } from './transaction';

const DEFAULT_PATCH_TTL_MS = 24 * 3600_000;
const DEFAULT_SWEEP_INTERVAL_MS = 15 * 60_000;

export type PostgresStoreOptions = {
  databaseUrl: string;
  patchTtlMs?: number;
  sweepIntervalMs?: number;
  now?: () => number;
};

/**
 * A selected row whose column aliases already match the record's field names.
 * Only the `timestamptz` columns differ: `pg` returns them as `Date`.
 */
type Row<T, DateField extends keyof T> = Omit<T, DateField> & Record<DateField, Date>;

const withExpiresAt = <T extends { expiresAt: number }>(row: Row<T, 'expiresAt'>) => ({
  ...row,
  expiresAt: row.expiresAt.getTime(),
});

const withCreatedAt = <T extends { createdAt: number }>(row: Row<T, 'createdAt'>) => ({
  ...row,
  createdAt: row.createdAt.getTime(),
});

const DETAIL_SELECT = `input_tokens AS "inputTokens", output_tokens AS "outputTokens",
         cached_input_tokens AS "cachedInputTokens", cache_write_tokens AS "cacheWriteTokens"`;

const detailParams = (detail: TokenDetail) => [
  detail.inputTokens ?? null,
  detail.outputTokens ?? null,
  detail.cachedInputTokens ?? null,
  detail.cacheWriteTokens ?? null,
];

/** Shared by stores that own a single table with an `expires_at` column. */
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
             revoked = FALSE,
             input_tokens = NULL,
             output_tokens = NULL,
             cached_input_tokens = NULL,
             cache_write_tokens = NULL`,
      [runId, key, expiresAt, maxTokens],
    );
    return key;
  }

  async findByKey(key: string): Promise<RunKeyRecord | undefined> {
    if (!key) return undefined;
    const res = await this.pool.query(
      `SELECT run_id AS "runId", key, expires_at AS "expiresAt", max_tokens AS "maxTokens", used, revoked
       FROM orchestrator_run_keys
       WHERE key = $1`,
      [key],
    );
    return res.rows[0] && withExpiresAt<RunKeyRecord>(res.rows[0]);
  }

  async addUsage(
    runId: string,
    tokens: number,
    detail: TokenDetail = {},
  ): Promise<{ used: number; maxTokens: number } | undefined> {
    const res = await this.pool.query(
      `UPDATE orchestrator_run_keys
       SET used = used + $2,
           input_tokens = COALESCE(input_tokens + $3::int, input_tokens, $3::int),
           output_tokens = COALESCE(output_tokens + $4::int, output_tokens, $4::int),
           cached_input_tokens = COALESCE(cached_input_tokens + $5::int, cached_input_tokens, $5::int),
           cache_write_tokens = COALESCE(cache_write_tokens + $6::int, cache_write_tokens, $6::int)
       WHERE run_id = $1
       RETURNING used, max_tokens AS "maxTokens"`,
      [runId, tokens, ...detailParams(detail)],
    );
    return res.rows[0];
  }

  async revoke(runId: string): Promise<({ used: number; key: string } & TokenDetail) | undefined> {
    const res = await this.pool.query(
      `UPDATE orchestrator_run_keys
       SET revoked = TRUE
       WHERE run_id = $1
       RETURNING used, key, ${DETAIL_SELECT}`,
      [runId],
    );
    const row = res.rows[0];
    return row && { used: row.used, key: row.key, ...readTokenDetail(row) };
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
    return existing.rows.length > 0 && isJtiRetryAllowed(existing.rows[0].run_key, runKey);
  }
}

/** The WHERE clause mirrors `callCountsTowardLimit`. */
const USAGE_SQL = `
  SELECT count(*)::int AS calls, coalesce(sum(bytes), 0)::int AS bytes
  FROM orchestrator_mcp_calls
  WHERE run_id = $1
    AND ($2::text IS NULL OR upstream = $2)
    AND (outcome IN ('success', 'error', 'timeout', 'pending') OR (outcome = 'over_limit' AND bytes > 0))
`;

/** Legacy fallback store for rows written before `orchestrator_runs`. */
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
    const found = await this.select(input.runId, null);
    if (!found) throw new Error(`mcp run ${input.runId} was not stored`);
    return found;
  }

  async find(runId: string): Promise<McpRunRecord | undefined> {
    return this.select(runId, new Date(this.now()));
  }

  private async select(runId: string, aliveAt: Date | null): Promise<McpRunRecord | undefined> {
    const res = await this.pool.query(
      `SELECT run_id AS "runId", initiator, verified, upstreams, expires_at AS "expiresAt"
       FROM orchestrator_mcp_runs
       WHERE run_id = $1 AND ($2::timestamptz IS NULL OR expires_at > $2)`,
      [runId, aliveAt],
    );
    const row = res.rows[0];
    return row && { ...withExpiresAt<McpRunRecord>(row), upstreams: normalizeUpstreams(row.upstreams) };
  }
}

function runFromRow({
  inputTokens,
  outputTokens,
  cachedInputTokens,
  cacheWriteTokens,
  ...row
}: Row<RunRecord, 'expiresAt'>): RunRecord {
  return {
    ...withExpiresAt<RunRecord>(row),
    // NULL columns are counts that were never reported.
    ...readTokenDetail({ inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens }),
    trigger: normalizeRunTrigger(row.trigger),
    upstreams: normalizeUpstreams(row.upstreams),
    extra: asStringRecord(row.extra),
  };
}

const RUN_SELECT = `
  SELECT run_id AS "runId", trigger, initiator, verified, upstreams, max_tokens AS "maxTokens",
         used_tokens AS "usedTokens", accumulated_key AS "accumulatedKey", waiting,
         wait_reason AS "waitReason", expires_at AS "expiresAt", extra, ${DETAIL_SELECT}
  FROM orchestrator_runs
  WHERE run_id = $1`;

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
    const aliveAt = options?.includeExpired ? null : new Date(this.now());
    const res = await this.pool.query(`${RUN_SELECT} AND ($2::timestamptz IS NULL OR expires_at > $2)`, [
      runId,
      aliveAt,
    ]);
    return res.rows[0] && runFromRow(res.rows[0]);
  }

  async extendExpiry(runId: string, ttlMs: number): Promise<void> {
    const next = new Date(nextExtendedExpiry(0, ttlMs, this.now()));
    // Grants and downloads follow the run, so a long wait must not sweep them before the run itself.
    for (const table of ['orchestrator_runs', 'orchestrator_repo_grants', 'orchestrator_bundle_downloads']) {
      await this.pool.query(`UPDATE ${table} SET expires_at = GREATEST(expires_at, $2) WHERE run_id = $1`, [
        runId,
        next,
      ]);
    }
  }

  async accumulateUsage(
    runId: string,
    key: string,
    used: number,
    detail: TokenDetail = {},
  ): Promise<({ usedTokens: number } & TokenDetail) | undefined> {
    // Same rule as `addUsageOnce`: repeating the last counted key adds nothing.
    const res = await this.pool.query(
      `UPDATE orchestrator_runs
       SET used_tokens = used_tokens + CASE WHEN accumulated_key IS DISTINCT FROM $2 THEN $3::int ELSE 0 END,
           accumulated_key = $2,
           input_tokens = CASE WHEN accumulated_key IS DISTINCT FROM $2
             THEN COALESCE(input_tokens + $4::int, input_tokens, $4::int) ELSE input_tokens END,
           output_tokens = CASE WHEN accumulated_key IS DISTINCT FROM $2
             THEN COALESCE(output_tokens + $5::int, output_tokens, $5::int) ELSE output_tokens END,
           cached_input_tokens = CASE WHEN accumulated_key IS DISTINCT FROM $2
             THEN COALESCE(cached_input_tokens + $6::int, cached_input_tokens, $6::int) ELSE cached_input_tokens END,
           cache_write_tokens = CASE WHEN accumulated_key IS DISTINCT FROM $2
             THEN COALESCE(cache_write_tokens + $7::int, cache_write_tokens, $7::int) ELSE cache_write_tokens END
       WHERE run_id = $1
       RETURNING used_tokens AS "usedTokens", ${DETAIL_SELECT}`,
      [runId, key, used, ...detailParams(detail)],
    );
    const row = res.rows[0];
    return row && { usedTokens: row.usedTokens, ...readTokenDetail(row) };
  }

  async setWaiting(runId: string, waiting: RunWaitState | null): Promise<void> {
    await this.pool.query(`UPDATE orchestrator_runs SET waiting = $2, wait_reason = $3 WHERE run_id = $1`, [
      runId,
      waiting?.waiting ?? false,
      waiting?.reason ?? null,
    ]);
  }

  async lockRun<T>(
    runId: string,
    fn: (record: RunRecord | undefined) => Promise<{ result: T; update?: RunLockUpdate }>,
  ): Promise<T> {
    return inTransaction(this.pool, async client => {
      const res = await client.query(`${RUN_SELECT} FOR UPDATE`, [runId]);
      const record: RunRecord | undefined = res.rows[0] && runFromRow(res.rows[0]);
      const { result, update } = await fn(record);
      if (record && update) {
        await client.query(`UPDATE orchestrator_runs SET extra = $2::jsonb, trigger = $3 WHERE run_id = $1`, [
          runId,
          JSON.stringify(update.extra ?? record.extra),
          update.trigger ?? record.trigger,
        ]);
      }
      return result;
    });
  }
}

const GRANT_COLUMNS = `id::text, run_id AS "runId", repo, branch, requester, initiator, approver, decision, reason,
  created_at AS "createdAt"`;

const grantFromRow = (row: Row<RepoGrantRecord, 'createdAt'>): RepoGrantRecord => ({
  ...withCreatedAt<RepoGrantRecord>(row),
  decision: normalizeRepoGrantDecision(row.decision),
});

export class PostgresRepoGrantStore extends ExpiringTableStore implements RepoGrantStore {
  constructor(pool: Pool, now: () => number = Date.now) {
    super(pool, 'orchestrator_repo_grants', now);
  }

  async record(input: RepoGrantDraft): Promise<RepoGrantRecord> {
    const res = await this.pool.query(
      `INSERT INTO orchestrator_repo_grants
         (run_id, repo, branch, requester, initiator, approver, decision, reason, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING ${GRANT_COLUMNS}`,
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
      `SELECT ${GRANT_COLUMNS} FROM orchestrator_repo_grants WHERE run_id = $1 ORDER BY orchestrator_repo_grants.id`,
      [runId],
    );
    return res.rows.map(grantFromRow);
  }
}

const DOWNLOAD_COLUMNS = `id::text, run_id AS "runId", repo, branch, created_at AS "createdAt"`;

export class PostgresBundleDownloadStore extends ExpiringTableStore implements BundleDownloadStore {
  constructor(pool: Pool, now: () => number = Date.now) {
    super(pool, 'orchestrator_bundle_downloads', now);
  }

  async record(input: BundleDownloadDraft): Promise<BundleDownloadRecord> {
    const res = await this.pool.query(
      `INSERT INTO orchestrator_bundle_downloads
         (run_id, repo, branch, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING ${DOWNLOAD_COLUMNS}`,
      [input.runId, input.repo, input.branch, new Date(this.now()), new Date(input.expiresAt)],
    );
    return withCreatedAt<BundleDownloadRecord>(res.rows[0]);
  }

  async listBundleDownloadsByRun(runId: string): Promise<BundleDownloadRecord[]> {
    const res = await this.pool.query(
      `SELECT ${DOWNLOAD_COLUMNS}
       FROM orchestrator_bundle_downloads
       WHERE run_id = $1
       ORDER BY orchestrator_bundle_downloads.id`,
      [runId],
    );
    return res.rows.map(row => withCreatedAt<BundleDownloadRecord>(row));
  }
}

const CALL_COLUMNS = `id::text, run_id AS "runId", initiator, upstream, tool, params, result_count AS "resultCount",
  bytes, duration_ms AS "durationMs", outcome, created_at AS "createdAt"`;

export class PostgresMcpCallLogStore implements McpCallLogStore {
  constructor(
    private readonly pool: Pool,
    private readonly now: () => number = Date.now,
  ) {}

  async append(entry: McpCallDraft): Promise<McpCallLogRecord> {
    return this.insert(this.pool, entry);
  }

  /**
   * One transaction per run. `hashtextextended` gives a bigint lock key.
   * The pending row is committed before the upstream call so another replica
   * blocks on the lock, then sees the reservation. Hash collisions only
   * serialize unrelated runs.
   */
  async reserveOrReject(request: McpReserveRequest): Promise<McpReserveResult> {
    const { runId, initiator, upstream, tool, params } = request;
    return inTransaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [runId]);
      const runUsage = await this.usageOn(client, runId);
      const upstreamUsage = upstream === null ? runUsage : await this.usageOn(client, runId, upstream);
      const rejection = limitRejection(runUsage, upstreamUsage, request);
      const row = await this.insert(client, {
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
    const res = await this.pool.query(
      `UPDATE orchestrator_mcp_calls
       SET outcome = $2, bytes = $3, duration_ms = $4, result_count = $5
       WHERE id = $1`,
      [id, outcome, bytes, durationMs, resultCount],
    );
    if ((res.rowCount ?? 0) === 0) throw new Error(`mcp call ${id} not found`);
  }

  async usage(runId: string): Promise<McpCallUsage> {
    return this.usageOn(this.pool, runId);
  }

  async listByRun(runId: string): Promise<McpCallLogRecord[]> {
    const res = await this.pool.query(
      `SELECT ${CALL_COLUMNS} FROM orchestrator_mcp_calls WHERE run_id = $1 ORDER BY orchestrator_mcp_calls.id`,
      [runId],
    );
    return res.rows.map(row => withCreatedAt<McpCallLogRecord>(row));
  }

  async sweepExpired(nowMs = this.now()): Promise<number> {
    const cutoff = new Date(nowMs - MCP_CALL_RETENTION_MS);
    const res = await this.pool.query(`DELETE FROM orchestrator_mcp_calls WHERE created_at <= $1`, [cutoff]);
    return res.rowCount ?? 0;
  }

  private async usageOn(queryable: Pool | PoolClient, runId: string, upstream?: string): Promise<McpCallUsage> {
    const res = await queryable.query(USAGE_SQL, [runId, upstream ?? null]);
    return res.rows[0];
  }

  private async insert(
    queryable: Pool | PoolClient,
    entry: Omit<McpCallLogRecord, 'id' | 'createdAt'>,
  ): Promise<McpCallLogRecord> {
    const res = await queryable.query(
      `INSERT INTO orchestrator_mcp_calls
         (run_id, initiator, upstream, tool, params, result_count, bytes, duration_ms, outcome, created_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10)
       RETURNING ${CALL_COLUMNS}`,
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
    return withCreatedAt<McpCallLogRecord>(res.rows[0]);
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

  const patches = new PostgresPatchStore(pool, { patchTtlMs: options.patchTtlMs, now });
  const stores = {
    runKeys: new PostgresRunKeyStore(pool, now),
    patches,
    jtis: new PostgresJtiStore(pool, now),
    mcpRuns: new PostgresMcpRunStore(pool, now),
    mcpCalls: new PostgresMcpCallLogStore(pool, now),
    runs: new PostgresRunStore(pool, now),
    repoGrants: new PostgresRepoGrantStore(pool, now),
    bundleDownloads: new PostgresBundleDownloadStore(pool, now),
    workspaces: new PostgresWorkspaceStore(pool, now),
  };
  const sweepExpired = (nowMs = now()) => sweepStores(stores, ms => patches.sweepExpired(ms), nowMs);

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
    ...stores,
    sweepExpired,
    async close() {
      if (timer) clearInterval(timer);
      await pool.end();
    },
  };
}
