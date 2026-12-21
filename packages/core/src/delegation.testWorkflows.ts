import { ApplicationFailure, proxyActivities, sleep } from '@temporalio/workflow';
import type {
  AgentResult,
  PrepareInput,
  RunAgentInput,
  SnapshotWorkspaceInput,
  SnapshotWorkspaceResult,
  VerifyInput,
  VerifyResult,
} from './config';
import type { SandboxHandle, SandboxProvider } from './sandbox/provider';
import { createDelegationWorkflow, userQuotaWorkflow } from './workflows';

export type TestSandboxActivities = {
  testSandboxCreate(input: PrepareInput): Promise<SandboxHandle>;
  testSandboxExec(handle: SandboxHandle, input: Omit<RunAgentInput, 'path'>): Promise<AgentResult>;
  testSandboxVerify(handle: SandboxHandle, input: Omit<VerifyInput, 'path'>): Promise<VerifyResult>;
  testSandboxSnapshot(handle: SandboxHandle, input: Omit<SnapshotWorkspaceInput, 'path'>): Promise<SnapshotWorkspaceResult>;
  testSandboxKill(handle: SandboxHandle): Promise<void>;
};

const testSandbox = proxyActivities<TestSandboxActivities>({
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 1 },
});

function createTestSandboxProvider(): SandboxProvider {
  return {
    create: input => testSandbox.testSandboxCreate(input),
    exec: (handle, input) => testSandbox.testSandboxExec(handle, input),
    verify: (handle, input) => testSandbox.testSandboxVerify(handle, input),
    snapshot: (handle, input) => testSandbox.testSandboxSnapshot(handle, input),
    kill: handle => testSandbox.testSandboxKill(handle),
  };
}

export { userQuotaWorkflow };

export const delegationWorkflow = createDelegationWorkflow(() => createTestSandboxProvider());

export async function echoChildWorkflow(input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const sleepMs = typeof input.sleepMs === 'number' ? input.sleepMs : 0;
  if (sleepMs > 0) {
    await sleep(sleepMs);
  }
  if (input.shouldFail === true) {
    throw ApplicationFailure.nonRetryable(String(input.errorMessage ?? 'child step failed'), 'ChildStepFailed');
  }
  if (input.loseWorkspace === true) {
    throw ApplicationFailure.nonRetryable('worktree disappeared on sandbox shard', 'workspace_lost');
  }
  if (input.badOutput === true) {
    return { wrongShape: 123 };
  }
  return {
    summary: `echo:${String(input.label ?? 'ok')}`,
    usedTokens: typeof input.usedTokens === 'number' ? input.usedTokens : 0,
    toolCalls: typeof input.toolCalls === 'number' ? input.toolCalls : 0,
    receivedWorkspace: input.workspace ?? null,
    receivedDelegation: input.delegation ?? null,
  };
}
