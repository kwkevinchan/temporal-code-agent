import type { AgentResult, VerifyResult } from '../config';
import type {
  SandboxCreateInput,
  SandboxExecInput,
  SandboxHandle,
  SandboxProvider,
  SandboxVerifyInput,
} from './provider';

export type FakeSandboxOptions = {
  sha?: string;
  execResult?:
    | AgentResult
    | ((handle: SandboxHandle, input: SandboxExecInput, call: number) => AgentResult | Promise<AgentResult>);
  verifyResult?:
    | VerifyResult
    | ((handle: SandboxHandle, input: SandboxVerifyInput, call: number) => VerifyResult | Promise<VerifyResult>);
};

/**
 * In-memory fake `SandboxProvider` for testing workflows without a real
 * sandbox Pod, git repository, or OpenCode binary.
 */
export class FakeSandboxProvider implements SandboxProvider {
  readonly created: SandboxCreateInput[] = [];
  readonly executed: Array<{ handle: SandboxHandle; input: SandboxExecInput }> = [];
  readonly verified: Array<{ handle: SandboxHandle; input: SandboxVerifyInput }> = [];
  readonly killed: SandboxHandle[] = [];
  private readonly sha: string;
  private readonly execResult: NonNullable<FakeSandboxOptions['execResult']>;
  private readonly verifyResult: NonNullable<FakeSandboxOptions['verifyResult']>;

  constructor(options: FakeSandboxOptions = {}) {
    this.sha = options.sha ?? 'deadbeef0000';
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
  }

  async create(input: SandboxCreateInput): Promise<SandboxHandle> {
    this.created.push(input);
    return {
      id: `${input.workspaceKey}/${input.taskId}`,
      path: `/fake-workspace/sessions/${input.workspaceKey}/${input.taskId}`,
      sha: this.sha,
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

  async kill(handle: SandboxHandle): Promise<void> {
    this.killed.push(handle);
  }
}
