import type { AgentResult, SnapshotWorkspaceResult, VerifyResult } from '../../domain/shared/constants';
import type {
  SandboxCreateInput,
  SandboxExecInput,
  SandboxHandle,
  SandboxProvider,
  SandboxSnapshotInput,
  SandboxVerifyInput,
} from '../../usecases/ports/sandboxProvider';

export type FakeSandboxOptions = {
  sha?: string;
  opencodeSessionId?: string;
  execResult?:
    | AgentResult
    | ((handle: SandboxHandle, input: SandboxExecInput, call: number) => AgentResult | Promise<AgentResult>);
  verifyResult?:
    | VerifyResult
    | ((handle: SandboxHandle, input: SandboxVerifyInput, call: number) => VerifyResult | Promise<VerifyResult>);
  snapshotResult?:
    | SnapshotWorkspaceResult
    | ((
        handle: SandboxHandle,
        input: SandboxSnapshotInput,
        call: number,
      ) => SnapshotWorkspaceResult | Promise<SnapshotWorkspaceResult>);
};

/**
 * In-memory fake `SandboxProvider` for testing workflows without a real
 * sandbox Pod, git repository, or OpenCode binary.
 */
export class FakeSandboxProvider implements SandboxProvider {
  readonly created: SandboxCreateInput[] = [];
  readonly executed: Array<{ handle: SandboxHandle; input: SandboxExecInput }> = [];
  readonly verified: Array<{ handle: SandboxHandle; input: SandboxVerifyInput }> = [];
  readonly snapshotted: Array<{ handle: SandboxHandle; input: SandboxSnapshotInput }> = [];
  readonly killed: SandboxHandle[] = [];
  private readonly sha: string;
  private readonly opencodeSessionId?: string;
  private readonly execResult: NonNullable<FakeSandboxOptions['execResult']>;
  private readonly verifyResult: NonNullable<FakeSandboxOptions['verifyResult']>;
  private readonly snapshotResult?: FakeSandboxOptions['snapshotResult'];

  constructor(options: FakeSandboxOptions = {}) {
    this.sha = options.sha ?? 'deadbeef0000';
    this.opencodeSessionId = options.opencodeSessionId;
    this.execResult =
      options.execResult ?? {
        summary: 'fake agent result',
        artifacts: [],
      };
    this.verifyResult =
      options.verifyResult ?? {
        passed: true,
        steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }],
      };
    this.snapshotResult = options.snapshotResult;
  }

  async create(input: SandboxCreateInput): Promise<SandboxHandle> {
    this.created.push(input);
    return {
      id: `${input.workspaceKey}/${input.taskId}`,
      path: `/fake-workspace/sessions/${input.workspaceKey}/${input.taskId}`,
      sha: input.scratch && !input.repo ? '' : this.sha,
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(this.opencodeSessionId ? { opencodeSessionId: this.opencodeSessionId } : {}),
    };
  }

  async exec(handle: SandboxHandle, input: SandboxExecInput): Promise<AgentResult> {
    this.executed.push({ handle, input });
    return typeof this.execResult === 'function'
      ? this.execResult(handle, input, this.executed.length)
      : this.execResult;
  }

  async verify(handle: SandboxHandle, input: SandboxVerifyInput): Promise<VerifyResult> {
    this.verified.push({ handle, input });
    return typeof this.verifyResult === 'function'
      ? this.verifyResult(handle, input, this.verified.length)
      : this.verifyResult;
  }

  async snapshot(handle: SandboxHandle, input: SandboxSnapshotInput): Promise<SnapshotWorkspaceResult> {
    this.snapshotted.push({ handle, input });
    if (this.snapshotResult) {
      return typeof this.snapshotResult === 'function'
        ? this.snapshotResult(handle, input, this.snapshotted.length)
        : this.snapshotResult;
    }
    return {
      patchRef: {
        id: `patch-${'f'.repeat(32)}`,
        bytes: 64,
        sha256: 'e'.repeat(64),
      },
      kind: input.repo ? 'git' : 'scratch',
      ...(input.repo ? { repo: input.repo } : {}),
      ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
      ...(handle.sha ? { baseCommit: handle.sha } : {}),
      ...(input.sessionId ? { opencodeSessionId: input.sessionId } : {}),
      compression: 'gzip',
      createdAt: Date.now(),
    };
  }

  async kill(handle: SandboxHandle): Promise<void> {
    this.killed.push(handle);
  }
}
