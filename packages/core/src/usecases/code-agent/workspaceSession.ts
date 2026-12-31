import type { CodeAgentInput } from '../../domain/contracts/input';
import type { WorkspaceActivityLease } from '../../domain/shared/constants';
import { WorkflowFailure } from '../../domain/shared/workflowFailure';
import {
  DEFAULT_WORKSPACE_LEASE_HEARTBEAT_MS,
  DEFAULT_WORKSPACE_LEASE_TTL_MS,
} from '../../domain/workspace/types';
import type { LeasedWorkspace, OrchestratorActivities } from '../ports/orchestratorActivities';
import type { SandboxHandle, SandboxProvider } from '../ports/sandboxProvider';
import { activityLeaseFor, waitLeaseRenewMs, waitLeaseTtlMs } from '../workspace/leaseMath';

export type WorkspaceActivities = Partial<
  Pick<
    OrchestratorActivities,
    | 'createWorkspace'
    | 'claimWorkspaceLease'
    | 'verifyWorkspaceLease'
    | 'heartbeatWorkspaceLease'
    | 'commitWorkspaceSnapshot'
    | 'releaseWorkspaceLease'
  >
>;

/** The workspace a run is bound to, if any, and the lease it holds on it. */
export class WorkspaceSession {
  /** True when a parent workflow holds the lease and owns the sandbox handle. */
  readonly delegated: boolean;
  id?: string;
  /** OpenCode session to continue. */
  sessionId?: string;
  snapshotUrl?: string;
  snapshotBaseCommit?: string;
  /** SHA-256 of the pushed patch, so that the chain-end snapshot does not keep it. */
  pushedPatchSha256?: string;
  /** Set when the worktree is gone, so there is nothing to snapshot. */
  lost = false;
  leaseHeartbeatMs = DEFAULT_WORKSPACE_LEASE_HEARTBEAT_MS;
  private owner?: string;
  private leaseId?: string;
  private leaseTtlMs = DEFAULT_WORKSPACE_LEASE_TTL_MS;
  private snapshotUploadUrl?: string;
  private heartbeatUrl?: string;
  private maxSnapshotBytes?: number;

  constructor(
    private readonly input: CodeAgentInput,
    private readonly activities: WorkspaceActivities,
    private readonly waitWindowMs: number,
  ) {
    this.id = input.workspace?.workspaceId;
    this.leaseId = input.workspace?.leaseId;
    this.sessionId = input.workspace?.sessionId;
    this.delegated = Boolean(this.leaseId);
  }

  /** Verifies the parent's lease, claims the named workspace, or creates one. Returns the parent's handle, if any. */
  async bind(owner: string | null, holder: string): Promise<SandboxHandle | undefined> {
    if (!owner) {
      throw new WorkflowFailure(
        'workspace operations require a verified owner from delegation grant',
        'workspace_not_found',
      );
    }
    this.owner = owner;
    if (this.delegated) return this.adoptParentLease(owner);
    const { claimWorkspaceLease, createWorkspace } = this.activities;
    const { id: workspaceId } = this;
    if (workspaceId) {
      if (!claimWorkspaceLease) {
        throw new WorkflowFailure('claimWorkspaceLease activity is not configured', 'workspace_not_found');
      }
      this.apply(await claimWorkspaceLease({ workspaceId, owner, holder, ...this.repository() }));
      return undefined;
    }
    if (!createWorkspace) {
      throw new WorkflowFailure('createWorkspace activity is not configured', 'workspace_not_found');
    }
    this.apply(await createWorkspace({ owner, holder, ...this.repository() }));
    return undefined;
  }

  private async adoptParentLease(owner: string): Promise<SandboxHandle> {
    const { verifyWorkspaceLease } = this.activities;
    const { id: workspaceId, leaseId } = this;
    if (!verifyWorkspaceLease || !workspaceId || !leaseId) {
      throw new WorkflowFailure('verifyWorkspaceLease activity is not configured', 'workspace_lease_lost');
    }
    const existingHandle = this.input.workspace?.existingHandle;
    if (!existingHandle?.path || !existingHandle.sandboxQueue) {
      throw new WorkflowFailure(
        'workspace.leaseId requires workspace.existingHandle with path and sandboxQueue',
        'workspace_lease_lost',
      );
    }
    this.apply(
      await verifyWorkspaceLease({
        workspaceId,
        owner,
        leaseId,
        expectedWorktreePath: existingHandle.path,
        expectedSandboxQueue: existingHandle.sandboxQueue,
        ...this.repository(),
      }),
    );
    return {
      ...existingHandle,
      workspaceId,
      ...(this.sessionId ? { opencodeSessionId: this.sessionId } : {}),
    };
  }

  private apply(granted: Omit<LeasedWorkspace, 'lease'> & Partial<Pick<LeasedWorkspace, 'lease'>>): void {
    this.id ??= granted.workspace.id;
    this.leaseId ??= granted.lease?.leaseId;
    this.snapshotUrl = granted.snapshotUrl;
    this.snapshotUploadUrl = granted.snapshotUploadUrl;
    this.heartbeatUrl = granted.heartbeatUrl;
    this.leaseHeartbeatMs = granted.leaseHeartbeatMs ?? this.leaseHeartbeatMs;
    this.leaseTtlMs = granted.leaseTtlMs ?? this.leaseTtlMs;
    this.maxSnapshotBytes = granted.maxSnapshotBytes ?? this.maxSnapshotBytes;
    const latest = granted.workspace.latestSnapshot;
    this.snapshotBaseCommit = latest?.baseCommit;
    this.sessionId ||= latest?.opencodeSessionId;
  }

  private repository(): { repo: string; baseBranch: string } | undefined {
    const { repo, baseBranch } = this.input;
    return repo ? { repo, baseBranch } : undefined;
  }

  private heldLease(): { workspaceId: string; owner: string; leaseId: string } | undefined {
    const { id: workspaceId, owner, leaseId } = this;
    return workspaceId && owner && leaseId ? { workspaceId, owner, leaseId } : undefined;
  }

  /** True when the workflow itself must renew the lease while it waits. */
  get renewsLease(): boolean {
    return Boolean(this.heldLease() && this.activities.heartbeatWorkspaceLease);
  }

  async heartbeat(
    update: { leaseTtlMs?: number; sandboxQueue?: string; worktreePath?: string } = {},
  ): Promise<void> {
    const held = this.heldLease();
    if (!held) return;
    const parentLease = this.delegated ? { keepLonger: true } : {};
    await this.activities.heartbeatWorkspaceLease?.({ ...held, ...update, ...parentLease });
  }

  /**
   * Switches the lease to a bounded wait TTL (25m default) renewed on a coarse 10m
   * interval (< half the wait TTL) so workflow history stays small, a single failed
   * renewal cannot drop the lease, and a force-terminated workflow releases its lease
   * within 25 minutes instead of staying busy for 12-24 hours.
   */
  heartbeatForWait(): Promise<void> {
    return this.heartbeat({ leaseTtlMs: this.waitTtlMs });
  }

  get waitTtlMs(): number {
    return waitLeaseTtlMs(this.leaseTtlMs, this.waitWindowMs);
  }

  get waitRenewMs(): number {
    return waitLeaseRenewMs(this.waitTtlMs, this.leaseHeartbeatMs);
  }

  activityLease(runKey: string | undefined): WorkspaceActivityLease | undefined {
    const { heartbeatUrl, leaseId, leaseHeartbeatMs } = this;
    return activityLeaseFor({ heartbeatUrl, leaseId, leaseHeartbeatMs }, runKey);
  }

  /** Uploads and commits a chain-end snapshot. A delegated lease leaves that to the parent. */
  async snapshot(
    sandboxProvider: SandboxProvider,
    handle: SandboxHandle | undefined,
    issueKey: () => Promise<string>,
  ): Promise<void> {
    const held = this.heldLease();
    const { snapshotUploadUrl, sessionId, maxSnapshotBytes } = this;
    const { commitWorkspaceSnapshot } = this.activities;
    if (this.delegated || this.lost || !held || !handle || !snapshotUploadUrl) return;
    if (!sandboxProvider.snapshot || !commitWorkspaceSnapshot) return;
    const runKey = await issueKey();
    const lease = this.activityLease(runKey);
    const snapshot = await sandboxProvider.snapshot(handle, {
      workspaceKey: this.input.workspaceKey,
      workspaceId: held.workspaceId,
      leaseId: held.leaseId,
      snapshotUploadUrl,
      runKey,
      ...(sessionId ? { sessionId } : {}),
      ...this.repository(),
      ...(this.pushedPatchSha256 ? { pushedPatchSha256: this.pushedPatchSha256 } : {}),
      ...(maxSnapshotBytes ? { maxBytes: maxSnapshotBytes } : {}),
      ...(lease ? { workspaceLease: lease } : {}),
    });
    await commitWorkspaceSnapshot({ ...held, snapshot, ...this.repository() });
  }

  /** Releases our own lease. A failure is ignored: the lease expires by itself. */
  async release(): Promise<void> {
    const held = this.heldLease();
    if (this.delegated || !held) return;
    await this.activities.releaseWorkspaceLease?.(held).catch(() => {});
  }
}
