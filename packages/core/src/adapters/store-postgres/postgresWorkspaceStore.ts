import type { Pool } from 'pg';
import { DEFAULT_TOMBSTONE_TTL_MS, isWorkspaceExpiredAt } from '../../domain/workspace/rules';
import {
  WorkspaceError,
  type WorkspaceLease,
  type WorkspaceRecord,
  type WorkspaceSnapshotMeta,
  type WorkspaceStatus,
} from '../../domain/workspace/types';
import type { WorkspaceSweepResult } from '../../domain/ledger/ports';
import { BaseWorkspaceStore, type LockedWorkspace } from '../store-memory/baseWorkspaceStore';
import { inTransaction } from './transaction';

type WorkspaceRow = {
  id: string;
  owner: string;
  status: WorkspaceStatus;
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
    status: row.status,
    ...(row.repo ? { repo: row.repo } : {}),
    ...(row.base_branch ? { baseBranch: row.base_branch } : {}),
    createdAt: row.created_at.getTime(),
    updatedAt: row.updated_at.getTime(),
    lastActivityAt: row.last_activity_at.getTime(),
    idleExpiresAt: row.idle_expires_at.getTime(),
    hardExpiresAt: row.hard_expires_at.getTime(),
    ...(row.tombstone_until ? { tombstoneUntil: row.tombstone_until.getTime() } : {}),
    lease: row.lease,
    latestSnapshot: row.latest_snapshot,
  };
}

/** Values for `$1` to `$10`: every column that can change after creation, preceded by the id. */
function mutableColumns(record: WorkspaceRecord): unknown[] {
  return [
    record.id,
    record.status,
    record.repo ?? null,
    record.baseBranch ?? null,
    new Date(record.updatedAt),
    new Date(record.lastActivityAt),
    new Date(record.idleExpiresAt),
    record.tombstoneUntil === undefined ? null : new Date(record.tombstoneUntil),
    record.lease && JSON.stringify(record.lease),
    record.latestSnapshot && JSON.stringify(record.latestSnapshot),
  ];
}

export class PostgresWorkspaceStore extends BaseWorkspaceStore {
  constructor(
    private readonly pool: Pool,
    now: () => number = Date.now,
  ) {
    super(now);
  }

  protected async insert(record: WorkspaceRecord): Promise<WorkspaceRecord> {
    const res = await this.pool.query<WorkspaceRow>(
      `INSERT INTO orchestrator_workspaces (
         id, status, repo, base_branch, updated_at, last_activity_at, idle_expires_at, tombstone_until,
         lease, latest_snapshot, owner, created_at, hard_expires_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13)
       RETURNING *`,
      [...mutableColumns(record), record.owner, new Date(record.createdAt), new Date(record.hardExpiresAt)],
    );
    return workspaceFromRow(res.rows[0]);
  }

  protected async withLock<T>(workspaceId: string, fn: (row: LockedWorkspace) => Promise<T>): Promise<T> {
    const outcome = await inTransaction(this.pool, async client => {
      const nowMs = this.now();
      const found = await client.query<WorkspaceRow>(
        `SELECT * FROM orchestrator_workspaces WHERE id = $1 FOR UPDATE`,
        [workspaceId],
      );
      try {
        const value = await fn({
          record: found.rows[0] && workspaceFromRow(found.rows[0]),
          nowMs,
          save: async record => {
            const updated = await client.query<WorkspaceRow>(
              `UPDATE orchestrator_workspaces
               SET status = $2, repo = $3, base_branch = $4, updated_at = $5, last_activity_at = $6,
                   idle_expires_at = $7, tombstone_until = $8, lease = $9::jsonb, latest_snapshot = $10::jsonb
               WHERE id = $1
               RETURNING *`,
              mutableColumns(record),
            );
            return workspaceFromRow(updated.rows[0]);
          },
          remove: async () => {
            await client.query(`DELETE FROM orchestrator_workspaces WHERE id = $1`, [workspaceId]);
          },
        });
        return { value };
      } catch (error) {
        // Returned instead of thrown, so an expiry or purge made on the way still commits.
        if (error instanceof WorkspaceError) return { error };
        throw error;
      }
    });
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  }

  async listByOwner(
    owner: string,
    options: { includeTombstones?: boolean; tombstoneTtlMs?: number } = {},
  ): Promise<WorkspaceRecord[]> {
    const nowMs = this.now();
    await this.sweepWorkspaces(options.tombstoneTtlMs ?? DEFAULT_TOMBSTONE_TTL_MS, nowMs);
    const res = await this.pool.query<WorkspaceRow>(
      `SELECT * FROM orchestrator_workspaces
       WHERE owner = $1
         AND (status = 'active' OR ($2 AND (tombstone_until IS NULL OR tombstone_until > $3)))
       ORDER BY last_activity_at DESC`,
      [owner, options.includeTombstones ?? false, new Date(nowMs)],
    );
    return res.rows.map(workspaceFromRow);
  }

  async sweepWorkspaces(tombstoneTtlMs: number, nowMs = this.now()): Promise<WorkspaceSweepResult> {
    return inTransaction(this.pool, async client => {
      const nowDate = new Date(nowMs);
      // Past the idle or hard expiry. A live lease can still keep an idle workspace alive.
      const candidates = await client.query<WorkspaceRow>(
        `SELECT * FROM orchestrator_workspaces
         WHERE status = 'active'
           AND (hard_expires_at <= $1 OR idle_expires_at <= $1)
         FOR UPDATE`,
        [nowDate],
      );
      const expired = candidates.rows.map(workspaceFromRow).filter(record => isWorkspaceExpiredAt(record, nowMs));
      if (expired.length > 0) {
        await client.query(
          `UPDATE orchestrator_workspaces
           SET status = 'expired',
               lease = NULL,
               latest_snapshot = NULL,
               updated_at = $2,
               tombstone_until = $3
           WHERE id = ANY($1::text[])`,
          [expired.map(record => record.id), nowDate, new Date(nowMs + tombstoneTtlMs)],
        );
      }
      const purged = await client.query(
        `DELETE FROM orchestrator_workspaces
         WHERE status IN ('expired', 'destroyed')
           AND tombstone_until IS NOT NULL
           AND tombstone_until <= $1`,
        [nowDate],
      );
      return {
        expired: expired.length,
        purgedTombstones: purged.rowCount ?? 0,
        expiredSnapshotIds: expired.flatMap(record => record.latestSnapshot?.patchRef.id ?? []),
      };
    });
  }
}
