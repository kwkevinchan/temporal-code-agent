import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ActivityFailure, ApplicationFailure, TimeoutFailure, type SearchAttributes } from '@temporalio/workflow';
import { MAX_SANDBOX_RETRIES, runCodeAgentWorkflow, type CodeAgentWorkflowDeps } from './codeAgent';
import type { PatchRef } from './config';
import { readInput } from './input';
import type { IssueRunKeyArgs } from './orchestrator/activities';
import type { VerifiedGrant, VerifyGrantInput } from './orchestrator/grant';
import { FakeSandboxProvider } from './sandbox/fakeProvider';
import type { PendingQuestion, WaitRuntime } from './wait';

type WaitAction =
  | { type: 'timeout' }
  | { type: 'answer'; answer: string; answeredBy?: string }
  | { type: 'stop'; reason?: string; stoppedBy?: string }
  | { type: 'inspect'; onWait: (api: TestWaitHandle) => void; then: WaitAction };

type TestWaitHandle = {
  pending: () => PendingQuestion | undefined;
  fireAnswer: (payload: unknown) => void;
  fireStop: (payload: unknown) => void;
  upserts: SearchAttributes[];
  logs: string[];
};

function createTestRuntime(options: { patched?: boolean; actions?: WaitAction[] } = {}): WaitRuntime & TestWaitHandle {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const upserts: SearchAttributes[] = [];
  const logs: string[] = [];
  const actions = [...(options.actions ?? [{ type: 'timeout' }])];
  const handle: TestWaitHandle = {
    upserts,
    logs,
    pending: () => handlers.get('pendingQuestion')?.() as PendingQuestion | undefined,
    fireAnswer: payload => {
      handlers.get('humanAnswer')?.(payload);
    },
    fireStop: payload => {
      handlers.get('stopRun')?.(payload);
    },
  };

  function apply(action: WaitAction): boolean {
    if (action.type === 'inspect') {
      action.onWait(handle);
      return apply(action.then);
    }
    if (action.type === 'answer') {
      handle.fireAnswer({ answer: action.answer, answeredBy: action.answeredBy });
      return true;
    }
    if (action.type === 'stop') {
      handle.fireStop({ reason: action.reason, stoppedBy: action.stoppedBy });
      return true;
    }
    return false;
  }

  const runtime: WaitRuntime & TestWaitHandle = {
    ...handle,
    patched: () => options.patched !== false,
    upsertSearchAttributes: attrs => {
      upserts.push(attrs);
    },
    setHandler: (def, handler) => {
      handlers.set(def.name, handler);
    },
    condition: async fn => {
      const action = actions.shift() ?? { type: 'timeout' as const };
      const signaled = apply(action);
      return signaled && fn();
    },
    sleep: async () => {},
    log: {
      info: message => logs.push(message),
      warn: message => logs.push(message),
    },
  };
  return runtime;
}

const samplePatchRef: PatchRef = {
  id: `patch-${'1'.repeat(32)}`,
  bytes: 128,
  sha256: 'a'.repeat(64),
};

const round2PatchRef: PatchRef = {
  id: `patch-${'2'.repeat(32)}`,
  bytes: 256,
  sha256: 'b'.repeat(64),
};

const baseCoderInput = {
  subagentType: 'coder',
  workspaceKey: 'billing',
  repo: 'owner/repo',
  baseBranch: 'main',
  spec: 'fix failing math helper',
};

function makeDeps(
  sandboxProvider: CodeAgentWorkflowDeps['sandboxProvider'],
  options: {
    verifyGrantError?: Error;
    verifyGrantResult?: (VerifiedGrant & { upsertSearchAttributes?: boolean }) | undefined;
    mcpUrl?: string;
    pushedFiles?: string[];
    changeUrl?: string;
    changeNumber?: number;
    revisionCount?: number;
    revokeUsedTokens?: number[];
    wait?: { patched?: boolean; actions?: WaitAction[] };
    onVerifyGrant?: (runtime: WaitRuntime & TestWaitHandle) => void;
  } = {},
) {
  const events: string[] = [];
  const calls = {
    verified: [] as VerifyGrantInput[],
    issued: [] as IssueRunKeyArgs[],
    sources: [] as Array<{ repo: string; branch: string }>,
    revoked: [] as string[],
    pushed: [] as Array<{
      repo: string;
      baseBranch: string;
      branch: string;
      patchRef: PatchRef;
      title: string;
      revise?: boolean;
    }>,
    revisions: [] as Array<{ repo: string; baseBranch: string; targetBranch: string }>,
  };

  const trackedProvider: CodeAgentWorkflowDeps['sandboxProvider'] = {
    async create(input) {
      events.push('create');
      return sandboxProvider.create(input);
    },
    async exec(handle, input) {
      events.push('exec');
      return sandboxProvider.exec(handle, input);
    },
    async verify(handle, input) {
      events.push('verify');
      return sandboxProvider.verify(handle, input);
    },
    async kill(handle) {
      events.push('kill');
      return sandboxProvider.kill(handle);
    },
  };

  const runtime = createTestRuntime(options.wait);
  let revokeIndex = 0;

  const deps: CodeAgentWorkflowDeps = {
    orchestrator: {
      async verifyGrant(args) {
        events.push('verifyGrant');
        calls.verified.push(args);
        options.onVerifyGrant?.(runtime);
        if (options.verifyGrantError) throw options.verifyGrantError;
        if (options.verifyGrantResult) return options.verifyGrantResult;
        return {
          verified: true,
          jti: 'jti-test',
          requestedBy: args.requestedBy ?? 'user:default/alice',
          approvedBy: args.approvedBy ?? 'user:default/alice',
          expiresAt: '2099-01-01T00:00:00Z',
        };
      },
      async issueRunKey(args) {
        events.push('issueRunKey');
        calls.issued.push(args);
        return {
          key: 'rk-test',
          baseUrl: 'http://orchestrator:8080/v1',
          ...(options.mcpUrl ? { mcpUrl: options.mcpUrl } : {}),
        };
      },
      async sourceFor(args) {
        calls.sources.push(args);
        return { bundleUrl: `http://orchestrator:8080/bundle/${args.repo}/${args.branch}` };
      },
      async revokeRunKey(args) {
        events.push('revokeRunKey');
        calls.revoked.push(args.runId);
        const sequence = options.revokeUsedTokens ?? [4321];
        const usedTokens = sequence[Math.min(revokeIndex, sequence.length - 1)];
        revokeIndex += 1;
        return { usedTokens };
      },
    },
    git: {
      async pushAndOpenPR(args) {
        events.push('pushAndOpenPR');
        calls.pushed.push(args);
        return {
          branchUrl: `https://github.com/${args.repo}/tree/${args.branch}`,
          compareUrl: `https://github.com/${args.repo}/compare/${args.baseBranch}...${args.branch}`,
          sha: 'abc1234',
          files: options.pushedFiles ?? ['src/hello.ts'],
          ...(options.changeUrl ? { changeUrl: options.changeUrl } : {}),
          ...(options.changeNumber !== undefined ? { changeNumber: options.changeNumber } : {}),
        };
      },
      async countAgentRevisions(args) {
        events.push('countAgentRevisions');
        calls.revisions.push(args);
        return options.revisionCount ?? 0;
      },
    },
    sandboxProvider: trackedProvider,
    workflowInfo: () => ({
      workflowId: 'wf-demo-1',
      runId: '01950000-0000-7000-8000-abcdef123456',
    }),
    nonCancellable: fn => fn(),
    runtime,
  };

  return { deps, calls, events, runtime };
}

function makeTimeoutError(timeoutType: 'HEARTBEAT' | 'SCHEDULE_TO_START') {
  const cause = new TimeoutFailure(`activity timed out (${timeoutType})`, undefined, timeoutType);
  return new ActivityFailure('Activity task timed out', 'runAgent', '1', undefined, undefined, cause);
}

function makeShutdownError(activityType = 'runAgent') {
  const cause = ApplicationFailure.retryable('sandbox worker shutting down', 'SandboxShutdown');
  return new ActivityFailure('Activity task failed', activityType, '1', undefined, undefined, cause);
}

test('researcher workflow runs through FakeSandboxProvider with extended TTL and revoke-before-kill order', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'Found implementation in src/foo.ts', artifacts: [] },
  });
  const { deps, calls, events } = makeDeps(sandbox);

  const result = await runCodeAgentWorkflow(
    [
      {
        subagentType: 'researcher',
        workspaceKey: 'billing',
        repo: 'owner/repo',
        baseBranch: 'main',
        spec: 'Where is foo implemented?',
        aiChatGrant: 'grant-token',
        aiChat: { requestedBy: 'user:default/alice', approvedBy: 'user:default/bob' },
      },
    ],
    deps,
  );

  assert.equal(result.summary, 'Found implementation in src/foo.ts');
  assert.equal(result.usedTokens, 4321);
  assert.deepEqual(events, ['verifyGrant', 'issueRunKey', 'create', 'exec', 'revokeRunKey', 'kill']);
  assert.equal(calls.verified.length, 1);
  assert.equal(calls.verified[0].grant, 'grant-token');
  assert.equal(calls.verified[0].requestedBy, 'user:default/alice');
  assert.equal(calls.verified[0].approvedBy, 'user:default/bob');
  assert.deepEqual(calls.issued, [
    {
      runId: 'wf-demo-1/01950000-0000-7000-8000-abcdef123456',
      ttlSeconds: (MAX_SANDBOX_RETRIES + 1) * 45 * 60,
      maxTokens: 200_000,
      mcp: { verified: true, requestedBy: 'user:default/alice' },
    },
  ]);
  assert.equal(sandbox.created.length, 1);
  assert.equal(sandbox.created[0].taskId, 'abcdef123456');
  assert.equal(sandbox.created[0].bundleUrl, 'http://orchestrator:8080/bundle/owner/repo/main');
  assert.equal(sandbox.executed.length, 1);
  assert.equal(sandbox.executed[0].handle.id, 'billing/abcdef123456');
  assert.equal(sandbox.executed[0].input.llmBaseUrl, 'http://orchestrator:8080/v1');
  assert.equal(sandbox.executed[0].input.runKey, 'rk-test');
  assert.equal(sandbox.executed[0].input.maxSeconds, 2400);
  assert.equal(sandbox.verified.length, 0);
  assert.equal(sandbox.killed.length, 1);
  assert.equal(calls.revoked.length, 1);
  assert.equal(calls.pushed.length, 0);
});

test('denied grant blocks sandbox creation and key', async () => {
  const provider = new FakeSandboxProvider();
  const deniedHarness = makeDeps(provider, {
    verifyGrantError: ApplicationFailure.nonRetryable('grant: signature', 'InvalidGrant'),
  });
  await assert.rejects(
    runCodeAgentWorkflow([baseCoderInput], deniedHarness.deps),
    /grant: signature/,
  );
  assert.equal(deniedHarness.calls.verified.length, 1);
  assert.equal(deniedHarness.calls.issued.length, 0);
  assert.equal(provider.created.length, 0);
});

test('coder workflow passes patchRef to pushAndOpenPR and keeps conclusion/links/files when bash log and files list are huge', async () => {
  const longAgentSummary = `INTRO_${'a'.repeat(1100)}_FINAL_CONCLUSION`;
  const longBashArtifacts = Array.from({ length: 20 }, (_, i) => ({
    name: 'bash',
    description: `cmd-${i}: ${'x'.repeat(150)}`,
  }));
  const manyFiles = Array.from({ length: 100 }, (_, i) => `packages/service-${i}/src/index.ts`);
  const sandbox = new FakeSandboxProvider({
    execResult: {
      summary: longAgentSummary,
      artifacts: longBashArtifacts,
      patchRef: samplePatchRef,
    },
    verifyResult: {
      passed: true,
      steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }],
    },
  });
  const { deps, calls } = makeDeps(sandbox, { pushedFiles: manyFiles });

  const result = await runCodeAgentWorkflow(
    [
      {
        subagentType: 'coder',
        workspaceKey: 'billing',
        repo: 'owner/repo',
        baseBranch: 'main',
        spec: 'Add hello helper\nwith tests',
      },
    ],
    deps,
  );

  assert.equal(calls.pushed.length, 1);
  assert.equal(calls.pushed[0].branch, 'code-agent/billing-abcdef123456');
  assert.equal(calls.pushed[0].title, 'Add hello helper');
  assert.deepEqual(calls.pushed[0].patchRef, samplePatchRef);
  assert.ok(Array.from(result.summary).length <= 2000, `got ${Array.from(result.summary).length} chars`);
  assert.ok(result.summary.includes('FINAL_CONCLUSION'), 'agent conclusion must survive 100 files + long bash');
  assert.ok(result.summary.includes('分支：https://github.com/owner/repo/tree/code-agent/billing-abcdef123456'));
  assert.ok(result.summary.includes('開 PR：https://github.com/owner/repo/compare/main...code-agent/billing-abcdef123456'));
  assert.ok(result.summary.includes('變更檔案：packages/service-0/src/index.ts'));
  assert.ok(result.summary.includes('packages/service-99/src/index.ts'));
  assert.equal(result.usedTokens, 4321);
  assert.equal(sandbox.killed.length, 1);
  assert.equal(calls.revoked.length, 1);
});

test('coder workflow passes on first verify, scales runKey limits, and kills once after verify', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: {
      summary: 'updated math.ts',
      artifacts: [{ name: 'bash', description: 'npm test' }],
      patchRef: samplePatchRef,
    },
    verifyResult: {
      passed: true,
      steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }],
    },
  });
  const { deps, calls, events } = makeDeps(sandbox);

  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.deepEqual(calls.issued, [
    {
      runId: 'wf-demo-1/01950000-0000-7000-8000-abcdef123456',
      ttlSeconds: (MAX_SANDBOX_RETRIES + 1) * 3 * 3600,
      maxTokens: 600_000,
      mcp: { verified: true, requestedBy: 'user:default/alice' },
    },
  ]);
  assert.equal(sandbox.created.length, 1);
  assert.equal(sandbox.executed.length, 1);
  assert.equal(sandbox.verified.length, 1);
  assert.equal(sandbox.killed.length, 1);
  assert.equal(calls.pushed.length, 1);
  assert.equal(calls.pushed[0].branch, 'code-agent/billing-abcdef123456');
  assert.equal(calls.pushed[0].title, 'fix failing math helper');
  assert.deepEqual(calls.pushed[0].patchRef, samplePatchRef);
  assert.ok(result.summary.includes('https://github.com/owner/repo/tree/code-agent/billing-abcdef123456'));
  assert.equal(result.usedTokens, 4321);
  assert.deepEqual(events, [
    'verifyGrant',
    'issueRunKey',
    'create',
    'exec',
    'verify',
    'revokeRunKey',
    'kill',
    'pushAndOpenPR',
  ]);
  assert.ok(result.artifacts.some(a => a.name === 'branch'));
  assert.ok(result.artifacts.some(a => a.name === 'verify' && a.description?.includes('round 1/3: passed')));
});

test('coder workflow with no patchRef returns noChangesResult and skips verify and pushAndOpenPR', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'Nothing needed changing', artifacts: [] },
  });
  const { deps, calls } = makeDeps(sandbox);

  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.ok(result.summary.includes('沒有變更'));
  assert.equal(sandbox.verified.length, 0);
  assert.equal(calls.pushed.length, 0);
  assert.equal(sandbox.killed.length, 1);
  assert.equal(calls.revoked.length, 1);
});

test('coder workflow returns noChangesResult without verifying or pushing when round 2 exec returns no patchRef', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) =>
      call === 1
        ? { summary: 'round 1 edit', artifacts: [], patchRef: samplePatchRef }
        : { summary: 'reverted my edit', artifacts: [] },
    verifyResult: {
      passed: false,
      steps: [{ command: 'npm test', ok: false, exitCode: 1, output: 'failed on round 1' }],
      failedCommand: 'npm test',
      errorOutput: 'failed on round 1',
    },
  });
  const { deps, calls, events } = makeDeps(sandbox);

  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.ok(result.summary.includes('沒有變更'));
  assert.equal(sandbox.executed.length, 2);
  assert.equal(sandbox.verified.length, 1, 'round 2 empty patch must skip verify');
  assert.equal(calls.pushed.length, 0);
  assert.equal(sandbox.killed.length, 1);
  assert.deepEqual(events, [
    'verifyGrant',
    'issueRunKey',
    'create',
    'exec',
    'verify',
    'exec',
    'revokeRunKey',
    'kill',
  ]);
});

test('coder workflow feeds verify error back on the same handle and pushes after fix passes', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) => ({
      summary: `round ${call} edit`,
      artifacts: [{ name: 'bash', description: `round-${call}-cmd` }],
      patchRef: call === 1 ? samplePatchRef : round2PatchRef,
    }),
    verifyResult: (_handle, _input, call) => {
      if (call === 1) {
        return {
          passed: false,
          steps: [{ command: 'npm test', ok: false, exitCode: 1, output: 'AssertionError: expected 4 got 5' }],
          failedCommand: 'npm test',
          errorOutput: 'AssertionError: expected 4 got 5',
        };
      }
      return {
        passed: true,
        steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'all green' }],
      };
    },
  });
  const { deps, calls, events } = makeDeps(sandbox);

  const result = await runCodeAgentWorkflow(
    [{ ...baseCoderInput, verifyCommands: ['npm test'] }],
    deps,
  );
  assert.equal(sandbox.created.length, 1, 'reuses the same sandbox handle across verify rounds');
  assert.equal(sandbox.executed.length, 2);
  assert.equal(sandbox.verified.length, 2);
  assert.equal(sandbox.executed[0].handle.id, sandbox.executed[1].handle.id);
  assert.deepEqual(sandbox.verified[0].input.commands, ['npm test']);
  assert.ok(sandbox.executed[1].input.spec.includes('npm test'));
  assert.ok(sandbox.executed[1].input.spec.includes('AssertionError: expected 4 got 5'));
  assert.equal(calls.pushed.length, 1);
  assert.deepEqual(calls.pushed[0].patchRef, round2PatchRef, 'pushes the fixed patchRef from round 2');
  assert.equal(sandbox.killed.length, 1, 'kill runs exactly once after the final verify');
  assert.deepEqual(events, [
    'verifyGrant',
    'issueRunKey',
    'create',
    'exec',
    'verify',
    'exec',
    'verify',
    'revokeRunKey',
    'kill',
    'pushAndOpenPR',
  ]);

  const verifyArtifacts = result.artifacts.filter(a => a.name === 'verify');
  assert.equal(verifyArtifacts.length, 2);
  assert.ok(verifyArtifacts[0].description?.includes('round 1/3: failed'));
  assert.ok(verifyArtifacts[1].description?.includes('round 2/3: passed'));
});

test('coder workflow stops without pushing after exceeding maxVerifyAttempts and truncates long failure output via truncateHeadTail', async () => {
  const longFailure = `FIRST_ERR_${'x'.repeat(2500)}_TS2322 on round 3`;
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) => ({
      summary: `attempt ${call}`,
      artifacts: [],
      patchRef: samplePatchRef,
    }),
    verifyResult: (_handle, _input, call) => ({
      passed: false,
      steps: [{ command: 'npm run typecheck', ok: false, exitCode: 2, output: `TS2322 on round ${call}` }],
      failedCommand: 'npm run typecheck',
      errorOutput: call === 3 ? longFailure : `TS2322 on round ${call}`,
    }),
  });
  const { deps, calls, events, runtime } = makeDeps(sandbox);

  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(sandbox.created.length, 1);
  assert.equal(sandbox.executed.length, 3);
  assert.equal(sandbox.verified.length, 3);
  assert.equal(sandbox.killed.length, 1);
  assert.equal(calls.pushed.length, 0, 'must not push when all verify rounds fail');
  assert.deepEqual(events, [
    'verifyGrant',
    'issueRunKey',
    'create',
    'exec',
    'verify',
    'exec',
    'verify',
    'exec',
    'verify',
    'revokeRunKey',
    'revokeRunKey',
    'kill',
  ]);
  assert.equal(result.reason, 'human_answer_timeout');
  assert.ok(Array.from(result.summary).length <= 2000);
  assert.ok(result.summary.includes('3/3'));
  assert.ok(result.summary.includes('npm run typecheck'));
  assert.ok(result.summary.includes('FIRST_ERR_'));
  assert.ok(result.summary.includes('TS2322 on round 3'));
  assert.match(result.summary, /省略 \d+ 字/);
  assert.deepEqual(runtime.upserts[0], { ApprovalPending: [true] });
  assert.deepEqual(runtime.upserts[runtime.upserts.length - 1], { ApprovalPending: [false] });

  const verifyArtifacts = result.artifacts.filter(a => a.name === 'verify');
  assert.equal(verifyArtifacts.length, 3);
  assert.ok(verifyArtifacts.every(a => a.description?.includes('failed at `npm run typecheck`')));
});

test('round 2 exec exception revokes key before killing handle once and never pushes', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) => {
      if (call === 2) throw new Error('round 2 agent crash');
      return { summary: 'round 1', artifacts: [], patchRef: samplePatchRef };
    },
    verifyResult: {
      passed: false,
      steps: [{ command: 'npm test', ok: false, exitCode: 1, output: 'failed' }],
      failedCommand: 'npm test',
      errorOutput: 'failed',
    },
  });
  const { deps, calls, events } = makeDeps(sandbox);

  await assert.rejects(runCodeAgentWorkflow([baseCoderInput], deps), /round 2 agent crash/);
  assert.equal(calls.pushed.length, 0);
  assert.equal(sandbox.killed.length, 1);
  assert.equal(calls.revoked.length, 1);
  assert.deepEqual(events, [
    'verifyGrant',
    'issueRunKey',
    'create',
    'exec',
    'verify',
    'exec',
    'revokeRunKey',
    'kill',
  ]);
});

test('sandbox failure revokes the run key even if kill throws in finally', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: async () => {
      throw new Error('agent crashed');
    },
  });
  const { deps, calls, events } = makeDeps(sandbox);
  deps.sandboxProvider.kill = async () => {
    events.push('kill');
    throw new Error('kill activity failed');
  };

  await assert.rejects(
    runCodeAgentWorkflow([{ ...baseCoderInput, subagentType: 'researcher' }], deps),
    /kill activity failed/,
  );

  assert.deepEqual(events, ['verifyGrant', 'issueRunKey', 'create', 'exec', 'revokeRunKey', 'kill']);
  assert.equal(calls.revoked.length, 1);
  assert.equal(calls.pushed.length, 0);
});

test('non-unavailable agent errors do not retry and still revoke key before kill', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: async () => {
      throw new Error('opencode exited 1: syntax error');
    },
  });
  const { deps, calls, events } = makeDeps(sandbox);

  await assert.rejects(
    runCodeAgentWorkflow(
      [{ subagentType: 'researcher', workspaceKey: 'billing', repo: 'owner/repo', baseBranch: 'main', spec: 'q' }],
      deps,
    ),
    /opencode exited 1/,
  );

  assert.equal(sandbox.created.length, 1, 'non-timeout errors must not retry');
  assert.deepEqual(events, ['verifyGrant', 'issueRunKey', 'create', 'exec', 'revokeRunKey', 'kill']);
  assert.equal(calls.revoked.length, 1);
});

test('bad input throws non-retryable ApplicationFailure without touching sandbox', async () => {
  const sandbox = new FakeSandboxProvider();
  const { deps, calls } = makeDeps(sandbox);

  await assert.rejects(
    runCodeAgentWorkflow([{ repo: 'owner/repo' }], deps),
    (err: unknown) => {
      assert.ok(err instanceof ApplicationFailure);
      assert.equal(err.nonRetryable, true);
      assert.equal(err.type, 'BadInput');
      return true;
    },
  );

  assert.equal(calls.verified.length, 0);
  assert.equal(calls.issued.length, 0);
  assert.equal(sandbox.created.length, 0);
});

test('coder workflow honors custom maxVerifyAttempts and readInput validates options', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'edit', artifacts: [], patchRef: samplePatchRef },
    verifyResult: {
      passed: false,
      steps: [{ command: 'npm test', ok: false, exitCode: 1, output: 'still broken' }],
      failedCommand: 'npm test',
      errorOutput: 'still broken',
    },
  });
  const { deps, calls } = makeDeps(sandbox);

  const result = await runCodeAgentWorkflow([{ ...baseCoderInput, maxVerifyAttempts: 2 }], deps);
  assert.equal(sandbox.executed.length, 2);
  assert.equal(sandbox.verified.length, 2);
  assert.equal(calls.pushed.length, 0);
  assert.equal(result.reason, 'human_answer_timeout');
  assert.deepEqual(calls.issued, [
    {
      runId: 'wf-demo-1/01950000-0000-7000-8000-abcdef123456',
      ttlSeconds: (MAX_SANDBOX_RETRIES + 1) * 2 * 3600,
      maxTokens: 400_000,
      mcp: { verified: true, requestedBy: 'user:default/alice' },
    },
  ]);
  assert.ok(result.summary.includes('2/2'));

  assert.throws(() => readInput([{ ...baseCoderInput, maxVerifyAttempts: 0 }]), /maxVerifyAttempts/);
  assert.throws(() => readInput([{ ...baseCoderInput, verifyCommands: [] }]), /verifyCommands/);
});

test('coder workflow displays PR/MR changeUrl and adds change artifact when GitHost opens a change', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'opened PR cleanly', artifacts: [], patchRef: samplePatchRef },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const prUrl = 'https://github.com/owner/repo/pull/99';
  const { deps } = makeDeps(sandbox, { changeUrl: prUrl, changeNumber: 99 });

  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.ok(result.summary.includes(`PR／MR：${prUrl}`));
  assert.ok(!result.summary.includes('未開 PR'));
  assert.ok(result.artifacts.some(a => a.name === 'change' && a.description === prUrl));
});

test('issueRunKey receives the verified grant identity and threads mcpUrl into exec', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'used the gateway', artifacts: [] },
  });
  const { deps, calls } = makeDeps(sandbox, { mcpUrl: 'http://orchestrator:8080/mcp' });
  await runCodeAgentWorkflow(
    [
      {
        subagentType: 'researcher',
        workspaceKey: 'billing',
        repo: 'owner/repo',
        baseBranch: 'main',
        spec: 'Where is foo?',
        aiChatGrant: 'grant-token',
        aiChat: { requestedBy: 'user:default/alice', approvedBy: 'user:default/bob' },
      },
    ],
    deps,
  );
  assert.deepEqual(calls.issued[0].mcp, { verified: true, requestedBy: 'user:default/alice' });
  assert.equal(sandbox.executed[0].input.mcpUrl, 'http://orchestrator:8080/mcp');
  assert.equal(sandbox.executed[0].input.runKey, 'rk-test');
});

test('unverified run never passes aiChat.requestedBy as the initiator and omits mcpUrl when the key has none', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'no gateway', artifacts: [] },
  });
  const { deps, calls } = makeDeps(sandbox, { verifyGrantResult: { verified: false } });
  await runCodeAgentWorkflow(
    [
      {
        subagentType: 'researcher',
        workspaceKey: 'billing',
        repo: 'owner/repo',
        baseBranch: 'main',
        spec: 'q',
        aiChat: { requestedBy: 'user:default/carol', approvedBy: 'user:default/carol' },
      },
    ],
    deps,
  );
  assert.deepEqual(calls.issued[0].mcp, { verified: false, requestedBy: null });
  assert.equal(sandbox.executed[0].input.mcpUrl, undefined);
});

test('unverified run with no aiChat passes a null requestedBy', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'anon', artifacts: [] },
  });
  const { deps, calls } = makeDeps(sandbox, { verifyGrantResult: { verified: false } });
  await runCodeAgentWorkflow(
    [{ subagentType: 'researcher', workspaceKey: 'billing', repo: 'owner/repo', baseBranch: 'main', spec: 'q' }],
    deps,
  );
  assert.deepEqual(calls.issued[0].mcp, { verified: false, requestedBy: null });
});

test('coder workflow with targetBranch checks out that branch and pushes a fast-forward revise commit', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'revised the PR', artifacts: [], patchRef: samplePatchRef },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const prUrl = 'https://github.com/owner/repo/pull/12';
  const { deps, calls, events } = makeDeps(sandbox, { changeUrl: prUrl, changeNumber: 12 });
  const targetBranch = 'code-agent/billing-prev';

  const result = await runCodeAgentWorkflow([{ ...baseCoderInput, targetBranch }], deps);
  assert.deepEqual(calls.revisions, [
    { repo: 'owner/repo', baseBranch: 'main', targetBranch },
  ]);
  assert.deepEqual(calls.sources, [{ repo: 'owner/repo', branch: targetBranch }]);
  assert.equal(sandbox.created.length, 1);
  assert.equal(sandbox.created[0].checkoutBranch, targetBranch);
  assert.equal(sandbox.created[0].baseBranch, 'main');
  assert.equal(calls.pushed.length, 1);
  assert.equal(calls.pushed[0].branch, targetBranch);
  assert.equal(calls.pushed[0].revise, true);
  assert.ok(result.summary.includes(`PR／MR：${prUrl}`));
  assert.ok(result.summary.includes(`分支：https://github.com/owner/repo/tree/${targetBranch}`));
  assert.ok(events.includes('countAgentRevisions'));
  assert.ok(events.includes('pushAndOpenPR'));
});

test('coder workflow stops without running the agent when the revision cap is reached', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'should not run', artifacts: [], patchRef: samplePatchRef },
  });
  let pending: PendingQuestion | undefined;
  const { deps, calls, events, runtime } = makeDeps(sandbox, {
    revisionCount: 3,
    wait: {
      actions: [
        {
          type: 'inspect',
          onWait: api => {
            pending = api.pending();
          },
          then: { type: 'timeout' },
        },
      ],
    },
  });

  const result = await runCodeAgentWorkflow(
    [{ ...baseCoderInput, targetBranch: 'code-agent/billing-prev' }],
    deps,
  );

  assert.equal(pending?.reason, 'revision_limit');
  assert.match(pending?.question ?? '', /來回次數達上限（3\/3）/);
  assert.match(result.summary, /來回次數達上限（3\/3）/);
  assert.equal(result.reason, 'human_answer_timeout');
  assert.equal(sandbox.created.length, 0);
  assert.equal(sandbox.executed.length, 0);
  assert.equal(calls.issued.length, 0, 'no run key before the wait: the sandbox does not exist yet');
  assert.equal(calls.pushed.length, 0);
  assert.deepEqual(events, ['verifyGrant', 'countAgentRevisions']);
  assert.deepEqual(runtime.upserts[0], { ApprovalPending: [true] });
  assert.deepEqual(runtime.upserts[1], { ApprovalPending: [false] });
});

test('unpatched revision-cap histories still conclude immediately without waiting', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'should not run', artifacts: [], patchRef: samplePatchRef },
  });
  const { deps, calls, events, runtime } = makeDeps(sandbox, {
    revisionCount: 3,
    wait: { patched: false },
  });
  const result = await runCodeAgentWorkflow(
    [{ ...baseCoderInput, targetBranch: 'code-agent/billing-prev' }],
    deps,
  );
  assert.equal(result.reason, 'revision_limit');
  assert.match(result.summary, /來回次數達上限（3\/3）/);
  assert.equal(sandbox.created.length, 0);
  assert.equal(calls.issued.length, 0);
  assert.deepEqual(events, ['verifyGrant', 'countAgentRevisions']);
  assert.deepEqual(runtime.upserts, []);
});

test('humanAnswer after revision cap creates the sandbox and continues in the same worktree', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'fixed after the cap', artifacts: [], patchRef: samplePatchRef },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, calls, events, runtime } = makeDeps(sandbox, {
    revisionCount: 3,
    wait: { actions: [{ type: 'answer', answer: 'one more try', answeredBy: 'user:alice' }] },
  });

  const result = await runCodeAgentWorkflow(
    [{ ...baseCoderInput, targetBranch: 'code-agent/billing-prev' }],
    deps,
  );

  assert.equal(sandbox.created.length, 1);
  assert.equal(sandbox.executed.length, 1);
  assert.match(sandbox.executed[0].input.spec, /## Human answer \(user:alice\)/);
  assert.match(sandbox.executed[0].input.spec, /one more try/);
  assert.equal(calls.issued.length, 1);
  assert.deepEqual(calls.issued[0].mcp, { verified: true, requestedBy: 'user:default/alice' });
  assert.equal(calls.pushed.length, 1);
  assert.equal(sandbox.killed.length, 1);
  assert.ok(events.indexOf('issueRunKey') > events.indexOf('countAgentRevisions'));
  assert.deepEqual(runtime.upserts[0], { ApprovalPending: [true] });
  assert.ok(result.summary.includes('fixed after the cap'));
});

test('agent_question waits, humanAnswer continues on the same handle, then verifies and pushes', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) =>
      call === 1
        ? { summary: 'stuck', artifacts: [], patchRef: samplePatchRef, question: 'use v2 client?' }
        : { summary: 'applied the answer', artifacts: [], patchRef: round2PatchRef },
    verifyResult: (_handle, _input, call) =>
      call === 1
        ? { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] }
        : { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  let pending: PendingQuestion | undefined;
  const { deps, calls, events, runtime } = makeDeps(sandbox, {
    revokeUsedTokens: [1000, 1500],
    wait: {
      actions: [
        {
          type: 'inspect',
          onWait: api => {
            pending = api.pending();
          },
          then: { type: 'answer', answer: 'yes, v2', answeredBy: 'user:bob' },
        },
      ],
    },
  });

  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(pending?.reason, 'agent_question');
  assert.equal(pending?.question, 'use v2 client?');
  assert.equal(sandbox.created.length, 1);
  assert.equal(sandbox.executed.length, 2);
  assert.equal(sandbox.executed[0].handle.id, sandbox.executed[1].handle.id);
  assert.match(sandbox.executed[1].input.spec, /## Human answer \(user:bob\)/);
  assert.match(sandbox.executed[1].input.spec, /yes, v2/);
  assert.equal(calls.issued.length, 2);
  assert.equal(calls.issued[1].maxTokens, 599_000);
  assert.deepEqual(calls.issued[1].mcp, calls.issued[0].mcp);
  assert.equal(calls.pushed.length, 1);
  assert.deepEqual(calls.pushed[0].patchRef, round2PatchRef);
  assert.equal(result.usedTokens, 1500);
  assert.equal(sandbox.killed.length, 1);
  assert.ok(events.indexOf('kill') === events.lastIndexOf('kill'));
  const firstRevoke = events.indexOf('revokeRunKey');
  const secondIssue = events.indexOf('issueRunKey', events.indexOf('issueRunKey') + 1);
  assert.ok(firstRevoke > 0 && secondIssue > firstRevoke, 'revoke before wait, reissue after the answer');
  assert.deepEqual(runtime.upserts[0], { ApprovalPending: [true] });
  assert.deepEqual(runtime.upserts[1], { ApprovalPending: [false] });
});

test('verify_failed wait plus humanAnswer re-runs the agent then pushes', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) => ({
      summary: `round ${call}`,
      artifacts: [],
      patchRef: call === 1 ? samplePatchRef : round2PatchRef,
    }),
    verifyResult: (_handle, _input, call) =>
      call === 1
        ? {
            passed: false,
            steps: [{ command: 'npm test', ok: false, exitCode: 1, output: 'still broken' }],
            failedCommand: 'npm test',
            errorOutput: 'still broken',
          }
        : { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  let pending: PendingQuestion | undefined;
  const { deps, calls } = makeDeps(sandbox, {
    wait: {
      actions: [
        {
          type: 'inspect',
          onWait: api => {
            pending = api.pending();
          },
          then: { type: 'answer', answer: 'skip the flaky test' },
        },
      ],
    },
  });

  const result = await runCodeAgentWorkflow([{ ...baseCoderInput, maxVerifyAttempts: 1 }], deps);
  assert.equal(pending?.reason, 'verify_failed');
  assert.equal(sandbox.executed.length, 2);
  assert.equal(calls.pushed.length, 1);
  assert.match(sandbox.executed[1].input.spec, /## Human answer/);
  assert.match(sandbox.executed[1].input.spec, /skip the flaky test/);
  assert.ok(result.summary.includes('round 2'));
});

test('stopRun while waiting names the reason and who stopped, and does not push', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'stuck', artifacts: [], patchRef: samplePatchRef, question: 'which API?' },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, calls } = makeDeps(sandbox, {
    wait: { actions: [{ type: 'stop', reason: 'enough', stoppedBy: 'user:carol' }] },
  });
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(result.reason, 'stopped');
  assert.match(result.summary, /user:carol/);
  assert.match(result.summary, /enough/);
  assert.equal(calls.pushed.length, 0);
  assert.equal(sandbox.killed.length, 1);
});

test('approvers set ApprovalGroups; toggle off skips upsert', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'stuck', artifacts: [], question: 'pick one' },
  });
  const withGroups = makeDeps(sandbox, {
    wait: { actions: [{ type: 'timeout' }] },
  });
  await runCodeAgentWorkflow(
    [{ ...baseCoderInput, approvers: ['group:platform', 'user:default/alice'] }],
    withGroups.deps,
  );
  assert.deepEqual(withGroups.runtime.upserts[0], {
    ApprovalPending: [true],
    ApprovalGroups: ['group:platform', 'user:default/alice'],
  });

  const offSandbox = new FakeSandboxProvider({
    execResult: { summary: 'stuck', artifacts: [], question: 'pick one' },
  });
  const off = makeDeps(offSandbox, {
    verifyGrantResult: {
      verified: true,
      jti: 'jti-test',
      requestedBy: 'user:default/alice',
      approvedBy: 'user:default/alice',
      expiresAt: '2099-01-01T00:00:00Z',
      upsertSearchAttributes: false,
    },
    wait: { actions: [{ type: 'timeout' }] },
  });
  await runCodeAgentWorkflow([baseCoderInput], off.deps);
  assert.deepEqual(off.runtime.upserts, []);
});

test('humanAnswer outside the wait is ignored; duplicate answers keep the first', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) =>
      call === 1
        ? { summary: 'stuck', artifacts: [], question: 'which?' }
        : { summary: 'done', artifacts: [], patchRef: samplePatchRef },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, runtime } = makeDeps(sandbox, {
    wait: {
      actions: [
        {
          type: 'inspect',
          onWait: api => {
            api.fireAnswer({ answer: 'first' });
            api.fireAnswer({ answer: 'second' });
          },
          then: { type: 'timeout' },
        },
      ],
    },
    onVerifyGrant: api => {
      api.fireAnswer({ answer: 'too early' });
    },
  });
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.ok(runtime.logs.some(line => /humanAnswer ignored: not waiting/.test(line)));
  assert.ok(runtime.logs.some(line => /already answered/.test(line)));
  assert.match(result.summary, /done/);
  assert.equal(sandbox.executed[1].input.spec.includes('first'), true);
  assert.equal(sandbox.executed[1].input.spec.includes('second'), false);
  assert.equal(sandbox.executed[1].input.spec.includes('too early'), false);
});

test('stopRun during the agent round ends after the round without pushing', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'edit', artifacts: [], patchRef: samplePatchRef },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, calls, runtime } = makeDeps(sandbox);
  const originalExec = deps.sandboxProvider.exec.bind(deps.sandboxProvider);
  deps.sandboxProvider.exec = async (handle, input) => {
    runtime.fireStop({ stoppedBy: 'user:dave', reason: 'cancel' });
    return originalExec(handle, input);
  };
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(result.reason, 'stopped');
  assert.match(result.summary, /user:dave/);
  assert.equal(calls.pushed.length, 0);
  assert.equal(sandbox.verified.length, 1, 'current round finishes, including verify');
  assert.equal(sandbox.killed.length, 1);
});

test('sandbox unavailable after a wait fails with SandboxLostDuringWait', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) => {
      if (call === 1) return { summary: 'stuck', artifacts: [], question: 'which?' };
      throw makeTimeoutError('HEARTBEAT');
    },
  });
  const { deps, calls } = makeDeps(sandbox, {
    wait: { actions: [{ type: 'answer', answer: 'go' }] },
  });
  await assert.rejects(
    runCodeAgentWorkflow([baseCoderInput], deps),
    (err: unknown) => {
      assert.ok(err instanceof ApplicationFailure);
      assert.equal(err.type, 'SandboxLostDuringWait');
      assert.equal(err.nonRetryable, true);
      return true;
    },
  );
  assert.equal(sandbox.created.length, 1, 'must not silently start over on another shard');
  assert.equal(calls.pushed.length, 0);
});

test('malformed signals are ignored', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'stuck', artifacts: [], question: 'which?' },
  });
  const { deps, runtime } = makeDeps(sandbox, {
    wait: {
      actions: [
        {
          type: 'inspect',
          onWait: api => {
            api.fireAnswer({ nope: true });
            api.fireStop('bad');
          },
          then: { type: 'timeout' },
        },
      ],
    },
  });
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(result.reason, 'human_answer_timeout');
  assert.ok(runtime.logs.some(line => /malformed/.test(line)));
});

test('readInput rejects invalid approvers used by the wait tests', () => {
  assert.throws(() => readInput([{ ...baseCoderInput, approvers: ['platform'] }]), /approvers/);
});


test('humanAnswer that arrives while the key is revoked before the wait is kept', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) =>
      call === 1
        ? { summary: 'stuck', artifacts: [], question: 'which?' }
        : { summary: 'done', artifacts: [], patchRef: samplePatchRef },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, calls, runtime } = makeDeps(sandbox, {
    wait: { actions: [{ type: 'timeout' }] },
  });
  const revoke = deps.orchestrator.revokeRunKey.bind(deps.orchestrator);
  let answeredDuringRevoke = false;
  deps.orchestrator.revokeRunKey = async args => {
    if (!answeredDuringRevoke && calls.issued.length === 1) {
      answeredDuringRevoke = true;
      runtime.fireAnswer({ answer: 'during revoke' });
    }
    return revoke(args);
  };
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(answeredDuringRevoke, true);
  assert.equal(sandbox.executed.length, 2);
  assert.match(sandbox.executed[1].input.spec, /during revoke/);
  assert.equal(calls.pushed.length, 1);
  assert.ok(result.summary.includes('done'));
});

test('stopRun during a passing round ends with a stopped conclusion that does not claim verify failed', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'edit', artifacts: [], patchRef: samplePatchRef },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, runtime } = makeDeps(sandbox);
  const originalExec = deps.sandboxProvider.exec.bind(deps.sandboxProvider);
  deps.sandboxProvider.exec = async (handle, input) => {
    runtime.fireStop({ stoppedBy: 'user:erin' });
    return originalExec(handle, input);
  };
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(result.reason, 'stopped');
  assert.match(result.summary, /user:erin/);
  assert.doesNotMatch(result.summary, /驗證失敗/);
});

test('unpatched histories ignore a returned question and do not wait', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'asked but old history', artifacts: [], patchRef: samplePatchRef, question: 'which?' },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, calls, runtime } = makeDeps(sandbox, { wait: { patched: false } });
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(sandbox.executed.length, 1);
  assert.equal(calls.pushed.length, 1, 'old behaviour: the run continues and pushes');
  assert.equal(result.reason, undefined);
  assert.deepEqual(runtime.upserts, []);
});

test('pendingQuestion carries the branch and change links of the revised branch', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'should not run', artifacts: [], patchRef: samplePatchRef },
  });
  let pending: PendingQuestion | undefined;
  const { deps } = makeDeps(sandbox, {
    revisionCount: 3,
    wait: {
      actions: [
        {
          type: 'inspect',
          onWait: api => {
            pending = api.pending();
          },
          then: { type: 'timeout' },
        },
      ],
    },
  });
  const lookups: Array<{ repo: string; baseBranch: string; branch: string }> = [];
  deps.git.branchLinks = async args => {
    lookups.push(args);
    return {
      branchUrl: `https://github.com/${args.repo}/tree/${args.branch}`,
      changeUrl: `https://github.com/${args.repo}/pull/7`,
    };
  };
  await runCodeAgentWorkflow([{ ...baseCoderInput, targetBranch: 'code-agent/billing-prev' }], deps);
  assert.deepEqual(lookups, [{ repo: 'owner/repo', baseBranch: 'main', branch: 'code-agent/billing-prev' }]);
  assert.equal(pending?.branchUrl, 'https://github.com/owner/repo/tree/code-agent/billing-prev');
  assert.equal(pending?.changeUrl, 'https://github.com/owner/repo/pull/7');
});

test('a failed link lookup does not stop the wait, and runs without targetBranch do not look up links', async () => {
  const capSandbox = new FakeSandboxProvider({ execResult: { summary: 'x', artifacts: [] } });
  let pending: PendingQuestion | undefined;
  const cap = makeDeps(capSandbox, {
    revisionCount: 3,
    wait: {
      actions: [
        {
          type: 'inspect',
          onWait: api => {
            pending = api.pending();
          },
          then: { type: 'timeout' },
        },
      ],
    },
  });
  cap.deps.git.branchLinks = async () => {
    throw new Error('host unavailable');
  };
  const capResult = await runCodeAgentWorkflow(
    [{ ...baseCoderInput, targetBranch: 'code-agent/billing-prev' }],
    cap.deps,
  );
  assert.equal(capResult.reason, 'human_answer_timeout');
  assert.equal(pending?.reason, 'revision_limit');
  assert.equal(pending?.branchUrl, undefined);

  const qSandbox = new FakeSandboxProvider({
    execResult: { summary: 'stuck', artifacts: [], question: 'which?' },
  });
  const q = makeDeps(qSandbox, { wait: { actions: [{ type: 'timeout' }] } });
  let looked = 0;
  q.deps.git.branchLinks = async () => {
    looked += 1;
    return {};
  };
  await runCodeAgentWorkflow([baseCoderInput], q.deps);
  assert.equal(looked, 0);
});

test('leaving the wait clears ApprovalGroups when approvers were set', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'stuck', artifacts: [], question: 'pick one' },
  });
  const { deps, runtime } = makeDeps(sandbox, { wait: { actions: [{ type: 'timeout' }] } });
  await runCodeAgentWorkflow([{ ...baseCoderInput, approvers: ['group:platform'] }], deps);
  assert.deepEqual(runtime.upserts[0], { ApprovalPending: [true], ApprovalGroups: ['group:platform'] });
  assert.deepEqual(runtime.upserts[1], { ApprovalPending: [false], ApprovalGroups: [] });
});
