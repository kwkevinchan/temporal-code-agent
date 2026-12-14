import { ActivityFailure, ApplicationFailure, TimeoutFailure } from '@temporalio/workflow';
import type { AgentResult, PrepareInput, RunAgentInput, VerifyInput, VerifyResult } from '../config';

/**
 * Returns true when an activity error indicates the selected sandbox died,
 * shut down (SIGTERM -> SandboxShutdown), or stopped polling (HEARTBEAT /
 * SCHEDULE_TO_START timeout).
 */
export function isSandboxUnavailableError(error: unknown): boolean {
  const check = (err: unknown): boolean => {
    if (!err || typeof err !== 'object') return false;
    if (err instanceof TimeoutFailure) {
      const t = err.timeoutType as unknown;
      return t === 'HEARTBEAT' || t === 'SCHEDULE_TO_START' || t === 4 || t === 2;
    }
    if (err instanceof ApplicationFailure) {
      return err.type === 'SandboxShutdown';
    }
    if (err instanceof ActivityFailure) {
      return check(err.cause);
    }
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
};

export type SandboxCreateInput = PrepareInput;

export type SandboxExecInput = Omit<RunAgentInput, 'path'>;

export type SandboxVerifyInput = Omit<VerifyInput, 'path'>;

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

  /** Optional file upload into the sandbox workspace (for future providers). */
  upload?(
    handle: SandboxHandle,
    remotePath: string,
    content: Uint8Array | string,
  ): Promise<void>;

  /** Optional file download from the sandbox workspace (for future providers). */
  download?(handle: SandboxHandle, remotePath: string): Promise<Uint8Array>;

  /** Releases sandbox resources after a run finishes, fails, or is cancelled. */
  kill(handle: SandboxHandle): Promise<void>;
}
