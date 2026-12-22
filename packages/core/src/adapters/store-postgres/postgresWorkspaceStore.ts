import { randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  DEFAULT_TOMBSTONE_TTL_MS,
  assertValidWorkspaceId,
  buildNewWorkspaceRecord,
  isWorkspaceExpiredAt,
  resolveActiveOrTombstone,
  transitionClaimLease,
  transitionDestroyWorkspace,
  transitionHeartbeatLease,
  transitionReleaseLease,
  transitionSaveSnapshot,
  transitionVerifyLease,
} from '../../domain/workspace/rules';
import {
  WorkspaceError,
  type WorkspaceLease,
  type WorkspaceRecord,
  type WorkspaceSnapshotMeta,
  type WorkspaceStatus,
} from '../../domain/workspace/types';
import type {
  ClaimWorkspaceLeaseStoreInput,
  CreateWorkspaceStoreInput,
  DestroyWorkspaceStoreInput,
  HeartbeatWorkspaceLeaseStoreInput,
  ReleaseWorkspaceLeaseStoreInput,
  SaveWorkspaceSnapshotStoreInput,
  VerifyWorkspaceLeaseStoreInput,
  WorkspaceStore,
  WorkspaceSweepResult,
} from '../../domain/ledger/ports';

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

function randomWorkspaceId(): string {
  return `ws-${randomBytes(16).toString('hex')}`;
}

function randomLeaseId(): string {
  return `lease-${randomBytes(16).toString('hex')}`;
}

export class PostgresWorkspaceStore implements WorkspaceStore {
  constructor(
    private readonly pool: Pool,
    private readonly now: () => number = Date.now,
  ) {}

  async create(input: CreateWorkspaceStoreInput): Promise<{ workspace: WorkspaceRecord; lease?: WorkspaceLease }> {
    const { workspace, lease } = buildNewWorkspaceRecord({
      id: randomWorkspaceId(),
      owner: input.owner,
      repo: input.repo,
      baseBranch: input.baseBranch,
      idleTtlMs: input.idleTtlMs,
      maxLifetimeMs: input.maxLifetimeMs,
      initialLease: input.initialLease
        ? { ...input.initialLease, leaseId: randomLeaseId() }
        : undefined,
      nowMs: this.now(),
    });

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
        workspace.id,
        workspace.owner,
        workspace.repo ?? null,
        workspace.baseBranch ?? null,
        new Date(workspace.createdAt),
        new Date(workspace.idleExpiresAt),
        new Date(workspace.hardExpiresAt),
        workspace.lease ? JSON.stringify(workspace.lease) : null,
      ],
    );
    return {
      workspace: workspaceFromRow(res.rows[0]),
      ...(lease ? { lease: { ...lease } } : {}),
    };
  }

  async inspect(
    workspaceId: string,
    owner: string,
    tombstoneTtlMs = DEFAULT_TOMBSTONE_TTL_MS,
  ): Promise<WorkspaceRecord> {
    assertValidWorkspaceId(workspaceId);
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
    assertValidWorkspaceId(input.workspaceId);
    return this.withRowLock(input.workspaceId, input.owner, input.tombstoneTtlMs, async (client, record, nowMs) => {
      const next = transitionClaimLease(record, {
        holder: input.holder,
        leaseId: randomLeaseId(),
        leaseTtlMs: input.leaseTtlMs,
        idleTtlMs: input.idleTtlMs,
        sandboxQueue: input.sandboxQueue,
        worktreePath: input.worktreePath,
        nowMs,
      });
      const updated = await client.query<WorkspaceRow>(
        `UPDATE orchestrator_workspaces
         SET lease = $2::jsonb,
             last_activity_at = $3,
             updated_at = $3,
             idle_expires_at = $4
         WHERE id = $1
         RETURNING *`,
        [
          input.workspaceId,
          JSON.stringify(next.lease),
          new Date(next.workspace.lastActivityAt),
          new Date(next.workspace.idleExpiresAt),
        ],
      );
      return { value: { workspace: workspaceFromRow(updated.rows[0]), lease: { ...next.lease } } };
    });
  }

  async verifyLease(
    input: VerifyWorkspaceLeaseStoreInput,
  ): Promise<{ workspace: WorkspaceRecord; lease: WorkspaceLease }> {
    assertValidWorkspaceId(input.workspaceId);
    return this.withRowLock(input.workspaceId, input.owner, input.tombstoneTtlMs, async (_client, record, nowMs) => {
      const result = transitionVerifyLease(record, {
        leaseId: input.leaseId,
        expectedWorktreePath: input.expectedWorktreePath,
        expectedSandboxQueue: input.expectedSandboxQueue,
        nowMs,
      });
      return { value: result };
    });
  }

  async heartbeatLease(input: HeartbeatWorkspaceLeaseStoreInput): Promise<WorkspaceLease> {
    assertValidWorkspaceId(input.workspaceId);
    return this.withRowLock(input.workspaceId, input.owner, input.tombstoneTtlMs, async (client, record, nowMs) => {
      const next = transitionHeartbeatLease(record, {
        leaseId: input.leaseId,
        leaseTtlMs: input.leaseTtlMs,
        idleTtlMs: input.idleTtlMs,
        sandboxQueue: input.sandboxQueue,
        worktreePath: input.worktreePath,
        nowMs,
      });
      await client.query(
        `UPDATE orchestrator_workspaces
         SET lease = $2::jsonb,
             last_activity_at = $3,
             updated_at = $3,
             idle_expires_at = $4
         WHERE id = $1`,
        [
          input.workspaceId,
          JSON.stringify(next.lease),
          new Date(next.workspace.lastActivityAt),
          new Date(next.workspace.idleExpiresAt),
        ],
      );
      return { value: { ...next.lease } };
    });
  }

  async saveSnapshot(
    input: SaveWorkspaceSnapshotStoreInput,
  ): Promise<{ workspace: WorkspaceRecord; previousSnapshotId?: string }> {
    assertValidWorkspaceId(input.workspaceId);
    return this.withRowLock(
      input.workspaceId,
      input.owner,
      DEFAULT_TOMBSTONE_TTL_MS,
      async (client, record, nowMs) => {
        const next = transitionSaveSnapshot(record, {
          leaseId: input.leaseId,
          snapshot: input.snapshot,
          repo: input.repo,
          baseBranch: input.baseBranch,
          nowMs,
        });
        const updated = await client.query<WorkspaceRow>(
          `UPDATE orchestrator_workspaces
           SET latest_snapshot = $2::jsonb,
               repo = $3,
               base_branch = $4,
               last_activity_at = $5,
               updated_at = $5
           WHERE id = $1
           RETURNING *`,
          [
            input.workspaceId,
            JSON.stringify(next.workspace.latestSnapshot),
            next.workspace.repo ?? null,
            next.workspace.baseBranch ?? null,
            new Date(next.workspace.lastActivityAt),
          ],
        );
        return {
          value: {
            workspace: workspaceFromRow(updated.rows[0]),
            ...(next.previousSnapshotId ? { previousSnapshotId: next.previousSnapshotId } : {}),
          },
        };
      },
    );
  }

  async releaseLease(input: ReleaseWorkspaceLeaseStoreInput): Promise<WorkspaceRecord> {
    assertValidWorkspaceId(input.workspaceId);
    return this.withRowLock(
      input.workspaceId,
      input.owner,
      DEFAULT_TOMBSTONE_TTL_MS,
      async (client, record, nowMs) => {
        const next = transitionReleaseLease(record, {
          leaseId: input.leaseId,
          idleTtlMs: input.idleTtlMs,
          nowMs,
        });
        if (!next.changed) return { value: next.workspace };
        const updated = await client.query<WorkspaceRow>(
          `UPDATE orchestrator_workspaces
           SET lease = NULL,
               last_activity_at = $2,
               updated_at = $2,
               idle_expires_at = $3
           WHERE id = $1
           RETURNING *`,
          [
            input.workspaceId,
            new Date(next.workspace.lastActivityAt),
            new Date(next.workspace.idleExpiresAt),
          ],
        );
        return { value: workspaceFromRow(updated.rows[0]) };
      },
    );
  }

  async destroy(
    input: DestroyWorkspaceStoreInput,
  ): Promise<{ workspace: WorkspaceRecord; removedSnapshotId?: string }> {
    assertValidWorkspaceId(input.workspaceId);
    return this.withRowLock(input.workspaceId, input.owner, input.tombstoneTtlMs, async (client, record, nowMs) => {
      const next = transitionDestroyWorkspace(record, {
        tombstoneTtlMs: input.tombstoneTtlMs,
        force: input.force,
        nowMs,
      });
      if (!next.changed) return { value: { workspace: next.workspace } };
      const updated = await client.query<WorkspaceRow>(
        `UPDATE orchestrator_workspaces
         SET status = 'destroyed',
             lease = NULL,
             latest_snapshot = NULL,
             updated_at = $2,
             tombstone_until = $3
         WHERE id = $1
         RETURNING *`,
        [
          input.workspaceId,
          new Date(next.workspace.updatedAt),
          new Date(next.workspace.tombstoneUntil!),
        ],
      );
      return {
        value: {
          workspace: workspaceFromRow(updated.rows[0]),
          ...(next.removedSnapshotId ? { removedSnapshotId: next.removedSnapshotId } : {}),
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
        if (!isWorkspaceExpiredAt(record, nowMs)) continue;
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
   * any lazy expiry or tombstone purge transition via the domain rules, and
   * commits transitions even when throwing a domain `WorkspaceError`.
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
      const resolved = resolveActiveOrTombstone(
        row ? workspaceFromRow(row) : undefined,
        workspaceId,
        owner,
        nowMs,
        tombstoneTtlMs,
      );
      if (resolved.status === 'purge') {
        await client.query(`DELETE FROM orchestrator_workspaces WHERE id = $1`, [workspaceId]);
        await client.query('COMMIT');
        throw new WorkspaceError('workspace_not_found', `workspace ${workspaceId} not found`);
      }

      let record = resolved.record;
      if (resolved.transitioned) {
        const updated = await client.query<WorkspaceRow>(
          `UPDATE orchestrator_workspaces
           SET status = 'expired',
               lease = NULL,
               latest_snapshot = NULL,
               updated_at = $2,
               tombstone_until = $3
           WHERE id = $1
           RETURNING *`,
          [workspaceId, new Date(record.updatedAt), new Date(record.tombstoneUntil!)],
        );
        record = workspaceFromRow(updated.rows[0]);
      }

      const outcome = await fn(client, record, nowMs);
      await client.query('COMMIT');
      if (outcome.error) throw outcome.error;
      return outcome.value as T;
    } catch (error) {
      if (error instanceof WorkspaceError) {
        await client.query('COMMIT').catch(() => {});
      } else {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw error;
    } finally {
      client.release();
    }
  }
}
