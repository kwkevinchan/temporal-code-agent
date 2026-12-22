'use strict';

const { ApplicationFailure, CancellationScope, CancelledFailure, proxyActivities, sleep } = require('@temporalio/workflow');
const { createCodeAgentWorkflow, createDelegationWorkflow, userQuotaWorkflow } = require('../dist/adapters/temporal-workflow/workflowBindings');

const testSandbox = proxyActivities({
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 1 },
});

function createTestSandboxProvider() {
  return {
    create: input => testSandbox.testSandboxCreate(input),
    exec: async (handle, input) => {
      // The test server does not skip time while an activity runs, so a long step sleeps here.
      const minutes = /takes (\d+) minutes/.exec(input.spec)?.[1];
      if (minutes) await sleep(Number(minutes) * 60_000);
      return testSandbox.testSandboxExec(handle, input);
    },
    verify: (handle, input) => testSandbox.testSandboxVerify(handle, input),
    snapshot: (handle, input) => testSandbox.testSandboxSnapshot(handle, input),
    kill: handle => testSandbox.testSandboxKill(handle),
  };
}

const delegationWorkflow = createDelegationWorkflow(() => createTestSandboxProvider());
const codeAgentWorkflow = createCodeAgentWorkflow(() => createTestSandboxProvider());

/** A code agent whose last work, such as a push, comes after its last lease renewal and takes longer than the TTL. */
async function slowFinishCodeAgentWorkflow(input) {
  const result = await codeAgentWorkflow(input);
  await sleep(3 * 60_000);
  return result;
}

async function echoChildWorkflow(input) {
  if (input.waitForCancel === true) {
    await CancellationScope.current().cancelRequested;
    throw new CancelledFailure('echoChildWorkflow cancelled');
  }
  const sleepMs = typeof input.sleepMs === 'number' ? input.sleepMs : 0;
  if (sleepMs > 0) {
    await sleep(sleepMs);
    if (CancellationScope.current().consideredCancelled) {
      throw new CancelledFailure('echoChildWorkflow cancelled');
    }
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
    ...(input.reason ? { reason: input.reason } : {}),
  };
}

module.exports = {
  userQuotaWorkflow,
  delegationWorkflow,
  codeAgentWorkflow,
  slowFinishCodeAgentWorkflow,
  echoChildWorkflow,
};
