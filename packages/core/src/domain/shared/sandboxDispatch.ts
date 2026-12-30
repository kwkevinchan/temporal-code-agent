/** Messages between a sandbox and the orchestrator that hands it Temporal activity tasks. */

export const SANDBOX_ACTIVITY_NAMES = [
  'prepareWorkspace',
  'verifyWorkspace',
  'runAgent',
  'cleanupWorkspace',
  'snapshotWorkspace',
] as const;

export type SandboxActivityName = (typeof SANDBOX_ACTIVITY_NAMES)[number];

export type SandboxTask = {
  /** Opaque. Names the task in heartbeats and in the result. Valid for one shard. */
  handle: string;
  activity: SandboxActivityName;
  input: unknown;
};

export type SandboxFailure = { message: string; type?: string; nonRetryable?: boolean; stack?: string };

export type SandboxOutcome =
  | { completed: { value?: unknown } }
  | { failed: SandboxFailure }
  | { cancelled: true };

export type SandboxHeartbeatReply = {
  /** The sandbox must stop the task. */
  abort: boolean;
  /** The workflow asked for the cancellation, so the task can report `cancelled`. */
  cancelled: boolean;
};
