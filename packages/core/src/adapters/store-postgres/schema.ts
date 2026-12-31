import type { Pool } from 'pg';

const SCHEMA_INIT_LOCK_ID = 724910823;

/**
 * Initializes the 9 `orchestrator_*` tables and their indexes under a
 * PostgreSQL advisory lock so concurrent replicas start safely.
 */
export async function initSchema(pool: Pool): Promise<void> {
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

        -- Columns added later. ALTER TABLE locks the table against the other replicas even when
        -- there is nothing to add, so it runs only for a table that lacks them.
        DO $$
        DECLARE
          target text;
        BEGIN
          FOREACH target IN ARRAY ARRAY['orchestrator_run_keys', 'orchestrator_runs'] LOOP
            IF NOT EXISTS (
              SELECT 1 FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = target AND column_name = 'input_tokens'
            ) THEN
              EXECUTE format(
                'ALTER TABLE %I
                   ADD COLUMN input_tokens INTEGER,
                   ADD COLUMN output_tokens INTEGER,
                   ADD COLUMN cached_input_tokens INTEGER,
                   ADD COLUMN cache_write_tokens INTEGER',
                target
              );
            END IF;
          END LOOP;
        END $$;
      `);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [SCHEMA_INIT_LOCK_ID]).catch(() => {});
    }
  } finally {
    client.release();
  }
}
