import { ApplicationFailure } from '@temporalio/activity';
import { isWorkspaceError, type WorkspaceRecord } from '../../domain/workspace/types';
import type { OrchestratorActivities } from '../../usecases/ports/orchestratorActivities';
import type { WorkspaceService } from '../../usecases/workspace/workspaceService';
import { discoverLiveSandboxes, type SandboxDiscoveryOptions } from '../temporal-client/discovery';
import { orchestratorBaseUrl } from '../env-config/parse';

type WorkspaceActivities = Pick<
  OrchestratorActivities,
  | 'discoverSandboxes'
  | 'createWorkspace'
  | 'claimWorkspaceLease'
  | 'verifyWorkspaceLease'
  | 'heartbeatWorkspaceLease'
  | 'commitWorkspaceSnapshot'
  | 'releaseWorkspaceLease'
  | 'destroyWorkspace'
  | 'inspectWorkspace'
  | 'listWorkspaces'
>;

/** Reports a `WorkspaceError` to Temporal as a non-retryable failure typed by its code. */
function withWorkspaceErrors<Args, Result>(run: (args: Args) => Promise<Result>) {
  return async (args: Args): Promise<Result> => {
    try {
      return await run(args);
    } catch (error) {
      if (isWorkspaceError(error)) throw ApplicationFailure.nonRetryable(error.message, error.code);
      throw error;
    }
  };
}

export function createWorkspaceActivities(
  workspaces: WorkspaceService,
  publicUrl: string,
  discoveryOptions: SandboxDiscoveryOptions = {},
): WorkspaceActivities {
  const { leaseHeartbeatMs, leaseTtlMs, maxSnapshotBytes } = workspaces.config;

  /** Adds the URLs and limits a sandbox needs to renew the lease and move snapshots. */
  function withSandboxLinks<T extends { workspace: WorkspaceRecord }>(leased: T) {
    const { id, latestSnapshot } = leased.workspace;
    const workspaceUrl = `${orchestratorBaseUrl(publicUrl)}/workspaces/${encodeURIComponent(id)}`;
    return {
      ...leased,
      snapshotUploadUrl: `${workspaceUrl}/snapshots`,
      heartbeatUrl: `${workspaceUrl}/heartbeat`,
      leaseHeartbeatMs,
      leaseTtlMs,
      maxSnapshotBytes,
      ...(latestSnapshot ? { snapshotUrl: `${workspaceUrl}/snapshots/latest` } : {}),
    };
  }

  return {
    /** Lists live sandbox task queues (`agent-sandbox-<N>`) so workflow replay stays deterministic. */
    discoverSandboxes: () => discoverLiveSandboxes(discoveryOptions),
    /** Creates a workspace, with an initial lease when a holder is given. */
    createWorkspace: withWorkspaceErrors(async args => withSandboxLinks(await workspaces.create(args))),
    /** Claims a lease and re-checks repository permissions. */
    claimWorkspaceLease: withWorkspaceErrors(async args => withSandboxLinks(await workspaces.claimLease(args))),
    /** Verifies a lease handed down by a parent workflow without claiming a new one. */
    verifyWorkspaceLease: withWorkspaceErrors(async args => withSandboxLinks(await workspaces.verifyLease(args))),
    heartbeatWorkspaceLease: withWorkspaceErrors(args => workspaces.heartbeatLease(args)),
    /** Points the workspace at a snapshot blob that is already stored. */
    commitWorkspaceSnapshot: withWorkspaceErrors(args => workspaces.commitSnapshot(args)),
    releaseWorkspaceLease: withWorkspaceErrors(args => workspaces.releaseLease(args)),
    /** Leaves a tombstone and removes the snapshot blob. */
    destroyWorkspace: withWorkspaceErrors(args => workspaces.destroy(args)),
    /** Reads one workspace of the caller, including expired and destroyed tombstones. */
    inspectWorkspace: withWorkspaceErrors(args => workspaces.inspect(args.workspaceId, args.owner)),
    /** Lists workspaces of the caller without waking a sandbox. */
    listWorkspaces: withWorkspaceErrors(args =>
      workspaces.list(args.owner, { includeTombstones: args.includeTombstones }),
    ),
  };
}
