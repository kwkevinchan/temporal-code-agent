import {
  DEFAULT_WORKSPACE_IDLE_TTL_DAYS,
  DEFAULT_WORKSPACE_LEASE_HEARTBEAT_MS,
  DEFAULT_WORKSPACE_LEASE_TTL_MS,
  DEFAULT_WORKSPACE_MAX_LIFETIME_DAYS,
  DEFAULT_WORKSPACE_TOMBSTONE_DAYS,
  WorkspaceError,
} from '../../domain/workspace/types';
import {
  WorkspaceService as WorkspaceServiceCore,
  type RepoAccessChecker,
  type WorkspaceServiceConfig,
  type WorkspaceServiceOptions,
} from '../../usecases/workspace/workspaceService';
import { parseSnapshotMaxBytes } from './configEntry';
import { parsePositiveInt } from './parse';
// TODO(refactor): use repoAllowlistEnv in the next commit
import { isReadable, repoAccessEnabled } from '../../orchestrator/repoAccess';

export * from '../../domain/workspace/types';
export type * from '../../usecases/workspace/workspaceService';

const DAY_MS = 24 * 3600_000;

/**
 * Loads workspace lifecycle, lease, and snapshot limits from environment variables.
 */
export function parseWorkspaceConfig(env: NodeJS.ProcessEnv = process.env): WorkspaceServiceConfig {
  const positiveInt = (raw: string | undefined, name: string, fallback: number) =>
    raw === undefined || raw.trim() === '' ? fallback : parsePositiveInt(raw, name);

  const idleDays = positiveInt(env.WORKSPACE_IDLE_TTL_DAYS, 'WORKSPACE_IDLE_TTL_DAYS', DEFAULT_WORKSPACE_IDLE_TTL_DAYS);
  const maxLifetimeDays = positiveInt(
    env.WORKSPACE_MAX_LIFETIME_DAYS,
    'WORKSPACE_MAX_LIFETIME_DAYS',
    DEFAULT_WORKSPACE_MAX_LIFETIME_DAYS,
  );
  const tombstoneDays = positiveInt(
    env.WORKSPACE_TOMBSTONE_DAYS,
    'WORKSPACE_TOMBSTONE_DAYS',
    DEFAULT_WORKSPACE_TOMBSTONE_DAYS,
  );
  const leaseTtlMs = positiveInt(env.WORKSPACE_LEASE_TTL_MS, 'WORKSPACE_LEASE_TTL_MS', DEFAULT_WORKSPACE_LEASE_TTL_MS);
  const leaseHeartbeatMs = positiveInt(
    env.WORKSPACE_LEASE_HEARTBEAT_MS,
    'WORKSPACE_LEASE_HEARTBEAT_MS',
    DEFAULT_WORKSPACE_LEASE_HEARTBEAT_MS,
  );
  if (leaseHeartbeatMs >= leaseTtlMs) {
    throw new Error(
      `WORKSPACE_LEASE_HEARTBEAT_MS (${leaseHeartbeatMs}) must be smaller than WORKSPACE_LEASE_TTL_MS (${leaseTtlMs})`,
    );
  }
  return {
    idleTtlMs: idleDays * DAY_MS,
    maxLifetimeMs: maxLifetimeDays * DAY_MS,
    tombstoneTtlMs: tombstoneDays * DAY_MS,
    leaseTtlMs,
    leaseHeartbeatMs,
    maxSnapshotBytes: parseSnapshotMaxBytes(env),
  };
}

/** Default check: the orchestrator itself must still be able to read the repository. */
const checkOrchestratorReadable: RepoAccessChecker = ({ repo }) => {
  if (repoAccessEnabled() && !isReadable(repo)) {
    throw new WorkspaceError(
      'workspace_repo_denied',
      `repository ${repo} is not readable by this orchestrator`,
    );
  }
  return true;
};

/** `WorkspaceService` that falls back to the repository allowlist from the environment. */
export class WorkspaceService extends WorkspaceServiceCore {
  constructor(options: WorkspaceServiceOptions) {
    super({ ...options, checkRepoAccess: options.checkRepoAccess ?? checkOrchestratorReadable });
  }
}
