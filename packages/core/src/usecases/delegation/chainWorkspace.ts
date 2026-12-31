import { messageOf } from '../../domain/shared/errorMessage';
import type { IssueRunKeyArgs, OrchestratorActivities } from '../ports/orchestratorActivities';
import type { SandboxHandle, SandboxProvider } from '../ports/sandboxProvider';
import type { DelegationRuntime } from '../ports/workflowRuntime';
import { activityLeaseFor, waitLeaseRenewMs, waitLeaseTtlMs } from '../workspace/leaseMath';

const SNAPSHOT_KEY_TTL_SECONDS = 300;

type ChainWorkspaceDeps = {
  orchestrator: Pick<
    OrchestratorActivities,
    | 'createWorkspace'
    | 'claimWorkspaceLease'
    | 'heartbeatWorkspaceLease'
    | 'commitWorkspaceSnapshot'
    | 'releaseWorkspaceLease'
    | 'issueRunKey'
    | 'revokeRunKey'
    | 'sourceFor'
  >;
  sandboxProvider: SandboxProvider;
};

type ChainWorkspaceSettings = {
  runId: string;
  delegationId: string;
  owner: string;
  workspaceKey: string;
};

/** `checkoutBranch` is set when the sandbox works on another branch than `baseBranch`. */
export type Source = { repo?: string; baseBranch?: string; checkoutBranch?: string };

/** The one workspace, lease and sandbox that all steps of a delegation share. */
export class ChainWorkspace {
  handle?: SandboxHandle;
  /** OpenCode session that the next agent step continues. */
  sessionId?: string;
  /** SHA-256 of the patch that a step pushed, so that the chain-end snapshot does not keep it. */
  pushedPatchSha256?: string;
  private access?: Awaited<ReturnType<OrchestratorActivities['createWorkspace']>>;
  /** Repository of the step that created the sandbox. */
  private source: Source = {};

  constructor(
    private readonly deps: ChainWorkspaceDeps,
    private readonly runtime: Pick<DelegationRuntime, 'nonCancellable' | 'now' | 'log'>,
    private readonly settings: ChainWorkspaceSettings,
  ) {}

  get id(): string | undefined {
    return this.access?.workspace.id;
  }

  /** `source` is the repository of the plan, which a reused workspace must match. */
  async acquire(workspaceId?: string, { repo, baseBranch }: Source = {}): Promise<void> {
    const { orchestrator } = this.deps;
    const { owner, runId: holder } = this.settings;
    this.access = workspaceId
      ? await orchestrator.claimWorkspaceLease({
          workspaceId,
          owner,
          holder,
          ...(repo ? { repo } : {}),
          ...(baseBranch ? { baseBranch } : {}),
        })
      : await orchestrator.createWorkspace({ owner, holder });
  }

  get held(): { workspaceId: string; owner: string; leaseId: string } | undefined {
    const workspaceId = this.id;
    const leaseId = this.access?.lease?.leaseId;
    return workspaceId && leaseId ? { workspaceId, owner: this.settings.owner, leaseId } : undefined;
  }

  async heartbeat(
    update: { leaseTtlMs?: number; worktreePath?: string; sandboxQueue?: string } = {},
  ): Promise<void> {
    if (this.held) await this.deps.orchestrator.heartbeatWorkspaceLease({ ...this.held, ...update });
  }

  /** Lease settings for a wait: a longer TTL that is renewed less often. */
  waitLease(waitMs: number): { leaseTtlMs: number; renewMs: number } {
    const { leaseTtlMs: normalTtlMs, leaseHeartbeatMs } = this.access!;
    const leaseTtlMs = waitLeaseTtlMs(normalTtlMs, waitMs);
    return { leaseTtlMs, renewMs: waitLeaseRenewMs(leaseTtlMs, leaseHeartbeatMs) };
  }

  /** Spread into the input of a sandbox activity that must keep the lease alive. */
  leaseInput(runKey: string | undefined) {
    const { heartbeatUrl, leaseHeartbeatMs = 0 } = this.access ?? {};
    const lease = this.held && activityLeaseFor({ ...this.held, heartbeatUrl, leaseHeartbeatMs }, runKey);
    return lease ? { workspaceLease: lease } : {};
  }

  /** The sandbox of the chain, created for the first agent step or for a child workflow with a repository. */
  async sandboxForAgent(runKey: string, { repo, baseBranch, checkoutBranch }: Source): Promise<SandboxHandle> {
    if (this.handle) return this.handle;
    const baseCommit = this.access?.workspace.latestSnapshot?.baseCommit;
    const { bundleUrl } =
      repo && baseBranch
        ? await this.deps.orchestrator.sourceFor({
            runId: this.settings.runId,
            repo,
            branch: checkoutBranch ?? baseBranch,
            ...(baseCommit ? { baseCommit } : {}),
          })
        : {};
    return this.createSandbox(runKey, {
      scratch: !repo,
      ...(repo ? { repo } : {}),
      ...(baseBranch ? { baseBranch } : {}),
      ...(checkoutBranch ? { checkoutBranch } : {}),
      ...(bundleUrl ? { bundleUrl } : {}),
    });
  }

  /**
   * Creates the sandbox to hand to a child workflow when no agent step ran before it: with the
   * repository of the child, else empty. The repository needs the key of an agent step, because
   * that records the run and its repository list, which the download checks.
   */
  async prepareSandboxForChild(repository?: { source: Source; key: IssueRunKeyArgs }): Promise<void> {
    if (this.handle) return;
    const needsKey = repository || this.access?.snapshotUrl || this.access?.heartbeatUrl;
    let runKey: string | undefined;
    if (repository) runKey = (await this.deps.orchestrator.issueRunKey(repository.key)).key;
    else if (needsKey) runKey = await this.issueKeyWithoutTokens();
    try {
      if (repository) await this.sandboxForAgent(runKey!, repository.source);
      else await this.createSandbox(runKey, { scratch: true });
    } finally {
      if (runKey) await this.runtime.nonCancellable(() => this.revokeKey());
    }
  }

  private async createSandbox(
    runKey: string | undefined,
    source: Source & { scratch: boolean; bundleUrl?: string },
  ): Promise<SandboxHandle> {
    const { delegationId, workspaceKey } = this.settings;
    const { id: workspaceId } = this;
    const snapshotUrl = this.access?.snapshotUrl;
    const handle = await this.deps.sandboxProvider.create({
      workspaceKey,
      taskId: `${delegationId}-chain`,
      ...source,
      ...(runKey ? { runKey } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(snapshotUrl ? { snapshotUrl } : {}),
      ...this.leaseInput(runKey),
    });
    this.handle = handle;
    if (source.repo) this.source = { repo: source.repo, baseBranch: source.baseBranch };
    this.sessionId ||= handle.opencodeSessionId;
    await this.heartbeat({ worktreePath: handle.path, sandboxQueue: handle.sandboxQueue });
    return handle;
  }

  /** Saves a chain-end snapshot unless the worktree is gone, then gives up the sandbox and the lease. */
  async close(worktreeLost: boolean): Promise<void> {
    const { held, handle } = this;
    if (!held) return;
    const { orchestrator, sandboxProvider } = this.deps;
    if (handle && !worktreeLost) {
      // A failed snapshot keeps the previous one, and the lease is still released.
      await this.snapshot(handle, held).catch(error =>
        this.warn('delegation chain-end snapshot failed; keeping previous snapshot', error),
      );
    }
    if (handle) await sandboxProvider.kill(handle).catch(() => {});
    await orchestrator
      .releaseWorkspaceLease(held)
      .catch(error => this.warn('delegation workspace lease release failed', error));
  }

  private async snapshot(handle: SandboxHandle, held: NonNullable<ChainWorkspace['held']>): Promise<void> {
    const { orchestrator, sandboxProvider } = this.deps;
    const { snapshotUploadUrl, maxSnapshotBytes } = this.access!;
    if (!snapshotUploadUrl || !sandboxProvider.snapshot) return;
    const { workspaceId, leaseId } = held;
    const { sessionId } = this;
    const { repo, baseBranch } = this.source;
    const source = { ...(repo ? { repo } : {}), ...(baseBranch ? { baseBranch } : {}) };
    const runKey = await this.issueKeyWithoutTokens();
    try {
      const { patchRef, kind, baseCommit, opencodeSessionId } = await sandboxProvider.snapshot(handle, {
        workspaceKey: this.settings.workspaceKey,
        workspaceId,
        leaseId,
        snapshotUploadUrl,
        runKey,
        ...(sessionId ? { sessionId } : {}),
        ...source,
        ...(this.pushedPatchSha256 ? { pushedPatchSha256: this.pushedPatchSha256 } : {}),
        ...(maxSnapshotBytes !== undefined ? { maxBytes: maxSnapshotBytes } : {}),
        ...this.leaseInput(runKey),
      });
      await orchestrator.commitWorkspaceSnapshot({
        ...held,
        snapshot: {
          patchRef,
          kind,
          ...(baseCommit ? { baseCommit } : {}),
          ...(opencodeSessionId ? { opencodeSessionId } : {}),
          compression: 'gzip',
          createdAt: this.runtime.now(),
        },
        ...source,
      });
    } finally {
      // Keeps the offline ticket, which the result delivery still needs.
      await this.revokeKey();
    }
  }

  /** A short key that only gives access to workspace uploads and downloads. */
  private async issueKeyWithoutTokens(): Promise<string> {
    const { runId } = this.settings;
    const { key } = await this.deps.orchestrator.issueRunKey({
      runId,
      ttlSeconds: SNAPSHOT_KEY_TTL_SECONDS,
      maxTokens: 0,
    });
    return key;
  }

  private async revokeKey(): Promise<void> {
    await this.deps.orchestrator.revokeRunKey({ runId: this.settings.runId }).catch(() => {});
  }

  private warn(message: string, error: unknown): void {
    const { delegationId } = this.settings;
    this.runtime.log.warn(message, { delegationId, workspaceId: this.id, error: messageOf(error) });
  }
}
