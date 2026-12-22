import type {
  AgentResult,
  PrepareInput,
  RunAgentInput,
  SnapshotWorkspaceInput,
  SnapshotWorkspaceResult,
  VerifyInput,
  VerifyResult,
} from '../../domain/shared/constants';

/**
 * Returns true when an activity error indicates the selected sandbox died,
 * shut down (SIGTERM -> SandboxShutdown), or stopped polling (HEARTBEAT /
 * SCHEDULE_TO_START timeout).
 */
export function isSandboxUnavailableError(error: unknown): boolean {
  const check = (err: unknown): boolean => {
    if (!err || typeof err !== 'object') return false;
    const maybe = err as { cause?: unknown; timeoutType?: unknown; type?: unknown };
    if (maybe.type === 'SandboxShutdown') return true;
    if (maybe.timeoutType !== undefined) {
      const t = maybe.timeoutType;
      if (t === 'HEARTBEAT' || t === 'SCHEDULE_TO_START' || t === 4 || t === 2) return true;
    }
    if (maybe.cause && maybe.cause !== err) {
      return check(maybe.cause);
    }
    return false;
  };
  return check(error);
}

/**
 * Opaque handle for a provisioned sandbox workspace.
 * Concrete providers attach backend details internally (such as a Temporal
 * task queue name or a container/pod id) without exposing them to workflows.
 */
export type SandboxHandle = {
  id: string;
  path: string;
  sha: string;
  /** Restored OpenCode session id when a snapshot was applied during provisioning. */
  opencodeSessionId?: string;
  /** First-class workspace id bound to this handle, if any. */
  workspaceId?: string;
  /** Sandbox task queue hosting this handle, when applicable. */
  sandboxQueue?: string;
};

export type SandboxCreateInput = PrepareInput;

export type SandboxExecInput = Omit<RunAgentInput, 'path'>;

export type SandboxVerifyInput = Omit<VerifyInput, 'path'>;

export type SandboxSnapshotInput = Omit<SnapshotWorkspaceInput, 'path'>;

/**
 * Abstraction over sandbox execution backends (StatefulSet + per-shard task
 * queues today; OpenSandbox or ephemeral Pods in the future).
 *
 * Workflows and the orchestrator depend only on this interface, never on
 * task queue names or Pod implementation details.
 */
export interface SandboxProvider {
  /** Provisions a workspace inside a sandbox and returns an opaque handle. */
  create(input: SandboxCreateInput): Promise<SandboxHandle>;

  /** Executes an agent run inside the provisioned sandbox workspace. */
  exec(handle: SandboxHandle, input: SandboxExecInput): Promise<AgentResult>;

  /** Runs repository verification commands inside the same provisioned sandbox workspace. */
  verify(handle: SandboxHandle, input: SandboxVerifyInput): Promise<VerifyResult>;

  /** Captures and uploads a chain-end workspace snapshot (diff + OpenCode session). */
  snapshot?(handle: SandboxHandle, input: SandboxSnapshotInput): Promise<SnapshotWorkspaceResult>;

  /** Releases sandbox resources after a run finishes, fails, or is cancelled. */
  kill(handle: SandboxHandle): Promise<void>;
}
