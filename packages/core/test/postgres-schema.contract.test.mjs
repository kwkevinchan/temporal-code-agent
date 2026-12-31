import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool, createPostgresOrchestratorStores } from './contractHarness.mjs';

const EXPECTED_TABLES = {
  orchestrator_bundle_downloads: {
    columns: [
      ['branch', 'text'],
      ['created_at', 'timestamp with time zone'],
      ['expires_at', 'timestamp with time zone'],
      ['id', 'bigint'],
      ['repo', 'text'],
      ['run_id', 'text'],
    ],
    indexes: [
      'idx_orchestrator_bundle_downloads_expires_at',
      'idx_orchestrator_bundle_downloads_run_id',
      'orchestrator_bundle_downloads_pkey',
    ],
  },
  orchestrator_mcp_calls: {
    columns: [
      ['bytes', 'integer'],
      ['created_at', 'timestamp with time zone'],
      ['duration_ms', 'integer'],
      ['id', 'bigint'],
      ['initiator', 'text'],
      ['outcome', 'text'],
      ['params', 'jsonb'],
      ['result_count', 'integer'],
      ['run_id', 'text'],
      ['tool', 'text'],
      ['upstream', 'text'],
    ],
    indexes: [
      'idx_orchestrator_mcp_calls_created_at',
      'idx_orchestrator_mcp_calls_run_id',
      'orchestrator_mcp_calls_pkey',
    ],
  },
  orchestrator_mcp_runs: {
    columns: [
      ['expires_at', 'timestamp with time zone'],
      ['initiator', 'text'],
      ['run_id', 'text'],
      ['upstreams', 'jsonb'],
      ['verified', 'boolean'],
    ],
    indexes: [
      'idx_orchestrator_mcp_runs_expires_at',
      'orchestrator_mcp_runs_pkey',
    ],
  },
  orchestrator_patches: {
    columns: [
      ['bytes', 'integer'],
      ['data', 'bytea'],
      ['expires_at', 'timestamp with time zone'],
      ['id', 'text'],
      ['sha256', 'text'],
    ],
    indexes: [
      'idx_orchestrator_patches_expires_at',
      'orchestrator_patches_pkey',
    ],
  },
  orchestrator_repo_grants: {
    columns: [
      ['approver', 'text'],
      ['branch', 'text'],
      ['created_at', 'timestamp with time zone'],
      ['decision', 'text'],
      ['expires_at', 'timestamp with time zone'],
      ['id', 'bigint'],
      ['initiator', 'text'],
      ['reason', 'text'],
      ['repo', 'text'],
      ['requester', 'text'],
      ['run_id', 'text'],
    ],
    indexes: [
      'idx_orchestrator_repo_grants_expires_at',
      'idx_orchestrator_repo_grants_run_id',
      'orchestrator_repo_grants_pkey',
    ],
  },
  orchestrator_run_keys: {
    columns: [
      ['cache_write_tokens', 'integer'],
      ['cached_input_tokens', 'integer'],
      ['expires_at', 'timestamp with time zone'],
      ['input_tokens', 'integer'],
      ['key', 'text'],
      ['max_tokens', 'integer'],
      ['output_tokens', 'integer'],
      ['revoked', 'boolean'],
      ['run_id', 'text'],
      ['used', 'integer'],
    ],
    indexes: [
      'idx_orchestrator_run_keys_expires_at',
      'orchestrator_run_keys_key_key',
      'orchestrator_run_keys_pkey',
    ],
  },
  orchestrator_runs: {
    columns: [
      ['accumulated_key', 'text'],
      ['cache_write_tokens', 'integer'],
      ['cached_input_tokens', 'integer'],
      ['expires_at', 'timestamp with time zone'],
      ['extra', 'jsonb'],
      ['initiator', 'text'],
      ['input_tokens', 'integer'],
      ['max_tokens', 'integer'],
      ['output_tokens', 'integer'],
      ['run_id', 'text'],
      ['trigger', 'text'],
      ['upstreams', 'jsonb'],
      ['used_tokens', 'integer'],
      ['verified', 'boolean'],
      ['wait_reason', 'text'],
      ['waiting', 'boolean'],
    ],
    indexes: [
      'idx_orchestrator_runs_expires_at',
      'orchestrator_runs_pkey',
    ],
  },
  orchestrator_used_jtis: {
    columns: [
      ['expires_at', 'timestamp with time zone'],
      ['jti', 'text'],
      ['run_key', 'text'],
    ],
    indexes: [
      'idx_orchestrator_used_jtis_expires_at',
      'orchestrator_used_jtis_pkey',
    ],
  },
  orchestrator_workspaces: {
    columns: [
      ['base_branch', 'text'],
      ['created_at', 'timestamp with time zone'],
      ['hard_expires_at', 'timestamp with time zone'],
      ['id', 'text'],
      ['idle_expires_at', 'timestamp with time zone'],
      ['last_activity_at', 'timestamp with time zone'],
      ['latest_snapshot', 'jsonb'],
      ['lease', 'jsonb'],
      ['owner', 'text'],
      ['repo', 'text'],
      ['status', 'text'],
      ['tombstone_until', 'timestamp with time zone'],
      ['updated_at', 'timestamp with time zone'],
    ],
    indexes: [
      'idx_orchestrator_workspaces_owner',
      'idx_orchestrator_workspaces_status_expiry',
      'idx_orchestrator_workspaces_tombstone',
      'orchestrator_workspaces_pkey',
    ],
  },
};

const databaseUrl = process.env.DATABASE_URL;
const requirePostgres = process.env.REQUIRE_POSTGRES_TESTS === 'true';
const skipReason = !databaseUrl && !requirePostgres ? 'DATABASE_URL not set' : false;

test('postgres schema exposes exact 9 orchestrator_* tables, column types, and indexes', { skip: skipReason }, async () => {
  assert.ok(databaseUrl, 'DATABASE_URL must be set when REQUIRE_POSTGRES_TESTS=true');

  const stores = await createPostgresOrchestratorStores({ databaseUrl });
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const colRes = await pool.query(`
      SELECT table_name, column_name, data_type
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name LIKE 'orchestrator_%'
      ORDER BY table_name, column_name
    `);
    const idxRes = await pool.query(`
      SELECT tablename AS table_name, indexname AS index_name
      FROM pg_indexes
      WHERE schemaname = 'public' AND tablename LIKE 'orchestrator_%'
      ORDER BY tablename, indexname
    `);

    const actualColumns = new Map();
    for (const row of colRes.rows) {
      if (!actualColumns.has(row.table_name)) actualColumns.set(row.table_name, []);
      actualColumns.get(row.table_name).push([row.column_name, row.data_type]);
    }

    const actualIndexes = new Map();
    for (const row of idxRes.rows) {
      if (!actualIndexes.has(row.table_name)) actualIndexes.set(row.table_name, []);
      actualIndexes.get(row.table_name).push(row.index_name);
    }

    const expectedTableNames = Object.keys(EXPECTED_TABLES).sort();
    assert.deepEqual([...actualColumns.keys()].sort(), expectedTableNames);
    assert.deepEqual([...actualIndexes.keys()].sort(), expectedTableNames);

    for (const table of expectedTableNames) {
      assert.deepEqual(
        actualColumns.get(table),
        EXPECTED_TABLES[table].columns,
        `column contract mismatch for ${table}`,
      );
      assert.deepEqual(
        actualIndexes.get(table),
        EXPECTED_TABLES[table].indexes,
        `index contract mismatch for ${table}`,
      );
    }
  } finally {
    await pool.end();
    await stores.close();
  }
});
