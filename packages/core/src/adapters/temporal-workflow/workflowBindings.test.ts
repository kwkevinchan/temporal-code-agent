import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ActivityFailure, ApplicationFailure, TimeoutFailure, type SearchAttributes } from '@temporalio/workflow';
import { MAX_SANDBOX_RETRIES, runCodeAgentWorkflow, type CodeAgentWorkflowDeps } from './codeAgentEntry';
import type { PatchRef } from '../../domain/shared/constants';
import { readInput as readWorkflowInput } from '../../domain/contracts/input';
import type {
  AcceptTicketArgs,
  AcceptTicketResult,
  DecideWriteApprovalsArgs,
  IssueRunKeyArgs,
  PendingWriteApprovals,
  ReauthStatus,
} from '../temporal-activities';
import type { VerifyGrantSettings } from '../../usecases/ports/orchestratorActivities';
import type { VerifiedGrant, VerifyGrantInput } from '../../usecases/ports/grantVerifier';
import { FakeSandboxProvider } from '../sandbox-fake/fakeProvider';
import { CodeAgentRun } from '../../usecases/code-agent/runState';
import type { PendingQuestion, PendingReauth } from '../../usecases/code-agent/waitLoop';
import type { WaitRuntime } from '../../usecases/ports/workflowRuntime';

const readInput = (args: unknown[]) => readWorkflowInput(args, 'wf-test');

type WaitAction =
  | { type: 'timeout' }
  | { type: 'tick' }
  | { type: 'answer'; answer: string; answeredBy?: string }
  | { type: 'stop'; reason?: string; stoppedBy?: string }
  | { type: 'reauth'; ticket: string }
  | { type: 'inspect'; onWait: (api: TestWaitHandle) => void; then: WaitAction };

type TestWaitHandle = {
  pending: () => PendingQuestion | undefined;
  pendingReauth: () => PendingReauth | undefined;
  fireAnswer: (payload: unknown) => void;
  fireStop: (payload: unknown) => void;
  fireReauth: (payload: unknown) => void;
  upserts: SearchAttributes[];
  logs: string[];
};

function createTestRuntime(
  options: {
    patched?: boolean;
    tokenExchange?: boolean;
    writeApproval?: boolean;
    repoAccess?: boolean;
    repoMemory?: boolean;
    actions?: WaitAction[];
    clock?: { now: number };
  } = {},
): WaitRuntime & TestWaitHandle {
  const handlers = new Map<
    string,
    { handler: (...args: unknown[]) => unknown; validator?: (...args: unknown[]) => void }
  >();
  const upserts: SearchAttributes[] = [];
  const logs: string[] = [];
  const actions = [...(options.actions ?? [{ type: 'timeout' }])];
  const callUpdate = (name: string, payload: unknown) => {
    const entry = handlers.get(name);
    if (!entry) return;
    entry.validator?.(payload);
    entry.handler(payload);
  };
  const handle: TestWaitHandle = {
    upserts,
    logs,
    pending: () => handlers.get('pendingQuestion')?.handler() as PendingQuestion | undefined,
    pendingReauth: () => handlers.get('pendingReauth')?.handler() as PendingReauth | undefined,
    fireAnswer: payload => callUpdate('humanAnswer', payload),
    fireStop: payload => callUpdate('stopRun', payload),
    fireReauth: payload => callUpdate('reauth', payload),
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
    if (action.type === 'reauth') {
      handle.fireReauth({ ticket: action.ticket });
      return true;
    }
    if (action.type === 'stop') {
      handle.fireStop({ reason: action.reason, stoppedBy: action.stoppedBy });
      return true;
    }
    if (action.type === 'timeout' && options.clock) {
      // Jump past any human-answer timeout so a wait that also ticks can end.
      options.clock.now += 48 * 60 * 60 * 1000;
    }
    return false;
  }

  const runtime: WaitRuntime & TestWaitHandle = {
    ...handle,
    patched: (id: string) => {
      if (options.patched === false) return false;
      if (id === 'token-exchange-ticket') return options.tokenExchange === true;
      if (id === 'mcp-write-approval') return options.writeApproval === true;
      if (id === 'repo-access') return options.repoAccess === true;
      if (id === 'repo-memory') return options.repoMemory === true;
      return true;
    },
    ...(options.clock ? { now: () => options.clock!.now } : {}),
    upsertSearchAttributes: attrs => {
      upserts.push(attrs);
    },
    setHandler: (def, handler, opts) => {
      handlers.set(def.name, { handler, validator: opts?.validator });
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
  role: 'coder',
  workspaceKey: 'billing',
  repo: 'owner/repo',
  baseBranch: 'main',
  spec: 'fix failing math helper',
};

function makeDeps(
  sandboxProvider: CodeAgentWorkflowDeps['sandboxProvider'],
  options: {
    verifyGrantError?: Error;
    verifyGrantResult?: (VerifiedGrant & VerifyGrantSettings) | undefined;
    mcpUrl?: string;
    pushedFiles?: string[];
    changeUrl?: string;
    changeNumber?: number;
    revisionCount?: number;
    revokeUsedTokens?: number[];
    wait?: {
      patched?: boolean;
      tokenExchange?: boolean;
      writeApproval?: boolean;
      repoAccess?: boolean;
      repoMemory?: boolean;
      actions?: WaitAction[];
      clock?: { now: number };
    };
    memoryResult?: { status: 'disabled' | 'skipped' | 'committed' | 'error'; reason?: string; sha?: string; changeUrl?: string; branchUrl?: string };
    memoryError?: Error;
    writeApprovals?: PendingWriteApprovals[];
    onVerifyGrant?: (runtime: WaitRuntime & TestWaitHandle) => void;
  } = {},
) {
  const events: string[] = [];
  const calls = {
    verified: [] as VerifyGrantInput[],
    issued: [] as IssueRunKeyArgs[],
    tickets: [] as AcceptTicketArgs[],
    reauthTickets: [] as string[],
    refreshes: [] as string[],
    writeDecisions: [] as DecideWriteApprovalsArgs[],
    clearedAdded: 0,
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
    proposeMemory: [] as Array<{
      repo: string;
      baseBranch: string;
      branch: string;
      spec: string;
      summary: string;
      files: string[];
      memoryCandidates?: string;
    }>,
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
  let writeCursor = 0;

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
      async acceptTicket(args) {
        events.push('acceptTicket');
        calls.tickets.push(args);
        return { accepted: false };
      },
      async refreshUserTicket(args) {
        events.push('refreshUserTicket');
        calls.refreshes.push(args.runId);
        return { ok: true };
      },
      async reauthStatus() {
        events.push('reauthStatus');
        return { trigger: 'automatic' };
      },
      async acceptReauthTicket(args) {
        events.push('acceptReauthTicket');
        calls.reauthTickets.push(args.ticket);
        return { accepted: false };
      },
      async clearReauth() {
        events.push('clearReauth');
      },
      async pendingWriteApprovals() {
        events.push('pendingWriteApprovals');
        const next = options.writeApprovals?.[writeCursor] ?? { pending: [] };
        writeCursor += 1;
        return next;
      },
      async decideWriteApprovals(args) {
        events.push('decideWriteApprovals');
        calls.writeDecisions.push(args);
        return { updated: args.ids.length };
      },
      async clearAddedRepos() {
        events.push('clearAddedRepos');
        calls.clearedAdded += 1;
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
      async proposeRepoMemory(args) {
        events.push('proposeRepoMemory');
        calls.proposeMemory.push(args);
        if (options.memoryError) throw options.memoryError;
        return options.memoryResult ?? { status: 'skipped' as const };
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
        role: 'researcher',
        workspaceKey: 'billing',
        repo: 'owner/repo',
        baseBranch: 'main',
        spec: 'Where is foo implemented?',
        delegation: {
          grant: 'grant-token',
          requestedBy: 'user:default/alice',
          approvedBy: 'user:default/bob',
        },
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
        role: 'coder',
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
  assert.ok(result.summary.includes('- **Branch**: https://github.com/owner/repo/tree/code-agent/billing-abcdef123456'));
  assert.ok(result.summary.includes('- **Open a PR**: https://github.com/owner/repo/compare/main...code-agent/billing-abcdef123456'));
  assert.ok(result.summary.includes('- **Changed files**: packages/service-0/src/index.ts'));
  assert.ok(result.summary.includes('packages/service-99/src/index.ts'));
  assert.equal(result.usedTokens, 4321);
  assert.equal(sandbox.killed.length, 1);
  assert.equal(calls.revoked.length, 1);
});

test('the workflow result carries the token counts of the run key', async () => {
  const sandbox = new FakeSandboxProvider({ execResult: { summary: 'answer', artifacts: [] } });
  const { deps } = makeDeps(sandbox);
  deps.orchestrator.revokeRunKey = async () => ({ usedTokens: 120, inputTokens: 100, cachedInputTokens: 80 });
  const result = await runCodeAgentWorkflow(
    [{ role: 'researcher', workspaceKey: 'billing', repo: 'owner/repo', baseBranch: 'main', spec: 'q' }],
    deps,
  );

  assert.equal(result.inputTokens, 100);
  assert.equal(result.cachedInputTokens, 80);
  assert.equal('cacheWriteTokens' in result, false);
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
    'pushAndOpenPR',
    'revokeRunKey',
    'kill',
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
  assert.ok(result.summary.includes('No changes'));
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
  assert.ok(result.summary.includes('No changes'));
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
    'pushAndOpenPR',
    'revokeRunKey',
    'kill',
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
  assert.match(result.summary, /\d+ characters omitted/);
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
    runCodeAgentWorkflow([{ ...baseCoderInput, role: 'researcher' }], deps),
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
      [{ role: 'researcher', workspaceKey: 'billing', repo: 'owner/repo', baseBranch: 'main', spec: 'q' }],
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
  assert.ok(result.summary.includes(`- **PR/MR**: ${prUrl}`));
  assert.ok(!result.summary.includes('no PR opened'));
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
        role: 'researcher',
        workspaceKey: 'billing',
        repo: 'owner/repo',
        baseBranch: 'main',
        spec: 'Where is foo?',
        delegation: {
          grant: 'grant-token',
          requestedBy: 'user:default/alice',
          approvedBy: 'user:default/bob',
        },
      },
    ],
    deps,
  );
  assert.deepEqual(calls.issued[0].mcp, { verified: true, requestedBy: 'user:default/alice' });
  assert.equal(sandbox.executed[0].input.mcpUrl, 'http://orchestrator:8080/mcp');
  assert.equal(sandbox.executed[0].input.runKey, 'rk-test');
});

test('unverified run never passes delegation.requestedBy as the initiator and omits mcpUrl when the key has none', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'no gateway', artifacts: [] },
  });
  const { deps, calls } = makeDeps(sandbox, { verifyGrantResult: { verified: false } });
  await runCodeAgentWorkflow(
    [
      {
        role: 'researcher',
        workspaceKey: 'billing',
        repo: 'owner/repo',
        baseBranch: 'main',
        spec: 'q',
        delegation: { requestedBy: 'user:default/carol', approvedBy: 'user:default/carol' },
      },
    ],
    deps,
  );
  assert.deepEqual(calls.issued[0].mcp, { verified: false, requestedBy: null });
  assert.equal(sandbox.executed[0].input.mcpUrl, undefined);
});

test('unverified run with no delegation passes a null requestedBy', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'anon', artifacts: [] },
  });
  const { deps, calls } = makeDeps(sandbox, { verifyGrantResult: { verified: false } });
  await runCodeAgentWorkflow(
    [{ role: 'researcher', workspaceKey: 'billing', repo: 'owner/repo', baseBranch: 'main', spec: 'q' }],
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
  assert.equal(sandbox.executed[0].input.skipPrBody, true);
  assert.equal(calls.pushed.length, 1);
  assert.equal(calls.pushed[0].branch, targetBranch);
  assert.equal(calls.pushed[0].revise, true);
  assert.ok(result.summary.includes(`- **PR/MR**: ${prUrl}`));
  assert.ok(result.summary.includes(`- **Branch**: https://github.com/owner/repo/tree/${targetBranch}`));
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
  assert.match(pending?.question ?? '', /Revision limit reached \(3\/3\)/);
  assert.match(result.summary, /Revision limit reached \(3\/3\)/);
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
  assert.match(result.summary, /Revision limit reached \(3\/3\)/);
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
            assert.throws(() => api.fireAnswer({ answer: 'second' }), /already answered/);
          },
          then: { type: 'timeout' },
        },
      ],
    },
    onVerifyGrant: api => {
      assert.throws(() => api.fireAnswer({ answer: 'too early' }), /not waiting/);
    },
  });
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  void runtime;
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

test('malformed updates are rejected by validators without advancing the wait', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'stuck', artifacts: [], question: 'which?' },
  });
  const { deps } = makeDeps(sandbox, {
    wait: {
      actions: [
        {
          type: 'inspect',
          onWait: api => {
            assert.throws(() => api.fireAnswer({ nope: true }), /malformed/);
            assert.throws(() => api.fireStop('bad'), /malformed/);
          },
          then: { type: 'timeout' },
        },
      ],
    },
  });
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(result.reason, 'human_answer_timeout');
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
  assert.doesNotMatch(result.summary, /Verification failed/);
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

const researcherInput = {
  role: 'researcher',
  workspaceKey: 'billing',
  repo: 'owner/repo',
  baseBranch: 'main',
  spec: 'Where is foo implemented?',
};

const USER_TOKEN = 'user-access-token-value';
const REFRESH_TOKEN = 'user-refresh-token-value';

function installAcceptedTicket(
  deps: CodeAgentWorkflowDeps,
  events: string[],
  calls: { tickets: AcceptTicketArgs[]; reauthTickets: string[] },
  statuses: ReauthStatus[],
  accept: (ticket: string) => boolean,
) {
  let statusIndex = 0;
  deps.orchestrator.acceptTicket = async args => {
    events.push('acceptTicket');
    calls.tickets.push(args);
    const result: AcceptTicketResult = { accepted: true, trigger: 'user', refreshIntervalMs: 60_000 };
    return result;
  };
  deps.orchestrator.reauthStatus = async () => {
    events.push('reauthStatus');
    const status = statuses[Math.min(statusIndex, statuses.length - 1)] ?? { trigger: 'user' as const };
    statusIndex += 1;
    return status;
  };
  deps.orchestrator.acceptReauthTicket = async args => {
    events.push('acceptReauthTicket');
    calls.reauthTickets.push(args.ticket);
    return { accepted: accept(args.ticket) };
  };
}

const idle: ReauthStatus = { trigger: 'user' };
const pendingReauth: ReauthStatus = {
  trigger: 'user',
  pending: { upstream: 'people', at: '2026-12-15T00:00:00.000Z' },
};

test('a patched run with no ticket does not accept one and never enters the re-login wait', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'Found implementation in src/foo.ts', artifacts: [] },
  });
  const { deps, calls, events, runtime } = makeDeps(sandbox, { wait: { tokenExchange: true } });
  const result = await runCodeAgentWorkflow([researcherInput], deps);
  assert.equal(result.summary, 'Found implementation in src/foo.ts');
  assert.deepEqual(events, ['verifyGrant', 'issueRunKey', 'create', 'exec', 'revokeRunKey', 'kill']);
  assert.equal(calls.tickets.length, 0);
  assert.equal(calls.refreshes.length, 0);
  assert.equal(runtime.upserts.some(attrs => 'ReauthPending' in attrs), false);
});

test('ticket ciphertext is passed to acceptTicket and a rejected ticket does not change the run', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'still automatic', artifacts: [] },
  });
  const cipher = 'header..iv.cipher.tag';
  const { deps, calls, events } = makeDeps(sandbox, { wait: { tokenExchange: true } });
  const result = await runCodeAgentWorkflow([{ ...researcherInput, delegation: { ticket: cipher } }], deps);
  assert.equal(result.summary, 'still automatic');
  assert.equal(calls.tickets.length, 1);
  assert.equal(calls.tickets[0].ticket, cipher);
  assert.equal(calls.tickets[0].workflowId, 'wf-demo-1');
  assert.equal(JSON.stringify(calls.tickets).includes(USER_TOKEN), false);
  assert.deepEqual(events, ['verifyGrant', 'acceptTicket', 'issueRunKey', 'create', 'exec', 'revokeRunKey', 'kill']);
});

test('an unpatched history ignores a ticket and does not call acceptTicket', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'old history', artifacts: [] },
  });
  const { deps, calls, events } = makeDeps(sandbox, {
    wait: { patched: false, tokenExchange: true },
  });
  await runCodeAgentWorkflow([{ ...researcherInput, delegation: { ticket: 'cipher' } }], deps);
  assert.equal(calls.tickets.length, 0);
  assert.deepEqual(events, ['verifyGrant', 'issueRunKey', 'create', 'exec', 'revokeRunKey', 'kill']);
});

test('reauth signal with a valid ticket starts another round and keeps the sandbox', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, input, call) => ({
      summary: call === 1 ? 'first' : `second:${input.spec.includes('Authorization renewed')}`,
      artifacts: [],
    }),
  });
  const { deps, calls, events, runtime } = makeDeps(sandbox, {
    wait: { tokenExchange: true, actions: [{ type: 'reauth', ticket: 'cipher-renewed' }] },
  });
  installAcceptedTicket(deps, events, calls, [idle, pendingReauth, idle, idle], () => true);
  const result = await runCodeAgentWorkflow([{ ...researcherInput, delegation: { ticket: 'cipher-start' } }], deps);
  assert.match(result.summary, /second:true/);
  assert.equal(sandbox.executed.length, 2);
  assert.match(sandbox.executed[1].input.spec, /## Authorization renewed/);
  assert.match(sandbox.executed[1].input.spec, /signed in again/);
  assert.deepEqual(calls.reauthTickets, ['cipher-renewed']);
  assert.equal(events.filter(event => event === 'kill').length, 1);
  assert.ok(events.indexOf('kill') > events.lastIndexOf('exec'));
  assert.equal(events.filter(event => event === 'create').length, 1);
  assert.deepEqual(
    runtime.upserts.filter(attrs => 'ReauthPending' in attrs),
    [{ ReauthPending: [true] }, { ReauthPending: [false] }],
  );
  assert.equal(JSON.stringify(calls.reauthTickets).includes(USER_TOKEN), false);
  assert.equal(JSON.stringify(result).includes(REFRESH_TOKEN), false);
});

test('an invalid reauth ticket is ignored and a later valid ticket resumes', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'after', artifacts: [] },
  });
  let seen: PendingReauth | undefined;
  const { deps, calls, events } = makeDeps(sandbox, {
    wait: {
      tokenExchange: true,
      actions: [
        {
          type: 'inspect',
          onWait: api => {
            seen = api.pendingReauth();
          },
          then: { type: 'reauth', ticket: 'bad-cipher' },
        },
        { type: 'reauth', ticket: 'good-cipher' },
      ],
    },
  });
  installAcceptedTicket(
    deps,
    events,
    calls,
    [idle, pendingReauth, pendingReauth, idle, idle],
    ticket => ticket === 'good-cipher',
  );
  await runCodeAgentWorkflow([{ ...researcherInput, delegation: { ticket: 'cipher-start' } }], deps);
  assert.deepEqual(seen, pendingReauth.pending);
  assert.deepEqual(calls.reauthTickets, ['bad-cipher', 'good-cipher']);
  assert.equal(sandbox.executed.length, 2);
  assert.match(sandbox.executed[1].input.spec, /Authorization renewed/);
});

test('a malformed reauth signal does not resume, and timeout continues without authorization', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'kept going', artifacts: [] },
  });
  const clock = { now: 5_000_000 };
  const { deps, calls, events } = makeDeps(sandbox, {
    wait: {
      tokenExchange: true,
      clock,
      actions: [
        {
          type: 'inspect',
          onWait: api => assert.throws(() => api.fireReauth({ ticket: '  ' }), /malformed/),
          then: { type: 'timeout' },
        },
      ],
    },
  });
  installAcceptedTicket(deps, events, calls, [idle, pendingReauth], () => true);
  const result = await runCodeAgentWorkflow([{ ...researcherInput, delegation: { ticket: 'cipher-start' } }], deps);
  assert.equal(result.summary, 'kept going');
  assert.equal(sandbox.executed.length, 1);
  assert.equal(calls.reauthTickets.length, 0);
  assert.ok(events.includes('clearReauth'));
  assert.equal(events.filter(event => event === 'reauthStatus').length, 2);
  assert.equal(runtimeHasReauthLeft(events), true);
});

function runtimeHasReauthLeft(events: string[]): boolean {
  const clear = events.indexOf('clearReauth');
  const lastStatus = events.lastIndexOf('reauthStatus');
  return clear !== -1 && lastStatus < clear;
}

test('stopRun ends the re-login wait without clearing the ticket and without killing the sandbox early', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'round', artifacts: [] },
  });
  const { deps, calls, events } = makeDeps(sandbox, {
    wait: { tokenExchange: true, actions: [{ type: 'stop', stoppedBy: 'user:erin', reason: 'enough' }] },
  });
  installAcceptedTicket(deps, events, calls, [idle, pendingReauth], () => true);
  const result = await runCodeAgentWorkflow([{ ...researcherInput, delegation: { ticket: 'cipher-start' } }], deps);
  assert.equal(result.reason, 'stopped');
  assert.match(result.summary, /user:erin/);
  assert.equal(events.includes('clearReauth'), false);
  assert.equal(events.filter(event => event === 'kill').length, 1);
  assert.equal(events.filter(event => event === 'create').length, 1);
  assert.ok(events.indexOf('kill') > events.indexOf('revokeRunKey'));
});

test('waiting refreshes the ticket on each tick, then a failed refresh is picked up as a re-login wait', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) =>
      call === 1
        ? { summary: 'stuck', artifacts: [], question: 'which?' }
        : { summary: 'done', artifacts: [], patchRef: samplePatchRef },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, calls, events, runtime } = makeDeps(sandbox, {
    wait: {
      tokenExchange: true,
      actions: [
        { type: 'tick' },
        { type: 'answer', answer: 'use v2', answeredBy: 'user:alice' },
        { type: 'tick' },
        { type: 'reauth', ticket: 'cipher-renewed' },
      ],
    },
  });
  installAcceptedTicket(
    deps,
    events,
    calls,
    [idle, idle, pendingReauth, idle, idle],
    () => true,
  );
  const result = await runCodeAgentWorkflow([{ ...baseCoderInput, delegation: { ticket: 'cipher-start' } }], deps);
  assert.equal(calls.refreshes.length, 2);
  assert.ok(result.summary.includes('done'));
  assert.match(sandbox.executed[1].input.spec, /Human answer/);
  assert.match(sandbox.executed[1].input.spec, /Authorization renewed/);
  assert.equal(events.filter(event => event === 'refreshUserTicket').length, 2);
  assert.deepEqual(
    runtime.upserts.filter(attrs => 'ReauthPending' in attrs),
    [{ ReauthPending: [true] }, { ReauthPending: [false] }],
  );
  assert.equal(
    runtime.upserts.some(attrs => 'ApprovalPending' in attrs && attrs.ReauthPending),
    false,
  );
});

const publishRequest = {
  id: 'w1',
  upstream: 'docs',
  tool: 'publish',
  arguments: { title: 'notes' },
  requestedAt: '2026-12-15T00:00:00.000Z',
};

const editRequest = {
  id: 'w2',
  upstream: 'docs',
  tool: 'edit',
  arguments: { path: 'a.ts' },
  requestedAt: '2026-12-15T00:00:01.000Z',
};

test('a round with no pending write calls does not wait', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'read only', artifacts: [] },
  });
  const { deps, events, runtime } = makeDeps(sandbox, { wait: { writeApproval: true } });
  const result = await runCodeAgentWorkflow([researcherInput], deps);
  assert.equal(result.summary, 'read only');
  assert.equal(sandbox.executed.length, 1);
  assert.equal(events.filter(event => event === 'pendingWriteApprovals').length, 1);
  assert.equal(events.includes('decideWriteApprovals'), false);
  assert.equal(runtime.upserts.some(attrs => 'ApprovalPending' in attrs), false);
});

test('an unpatched history does not read write approvals', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'old history', artifacts: [] },
  });
  const { deps, calls, events } = makeDeps(sandbox, {
    wait: { patched: false, writeApproval: true },
    writeApprovals: [{ pending: [publishRequest] }],
  });
  await runCodeAgentWorkflow([researcherInput], deps);
  assert.equal(events.includes('pendingWriteApprovals'), false);
  assert.equal(calls.writeDecisions.length, 0);
  assert.equal(sandbox.executed.length, 1);
});

test('approving pending write calls runs another researcher round with the approval note', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, input, call) => ({
      summary: call === 1 ? 'asked' : `again:${input.spec.includes('docs__publish')}`,
      artifacts: [],
    }),
  });
  let question: PendingQuestion | undefined;
  const { deps, calls, events, runtime } = makeDeps(sandbox, {
    wait: {
      writeApproval: true,
      actions: [
        {
          type: 'inspect',
          onWait: api => {
            question = api.pending();
          },
          then: { type: 'answer', answer: 'approve', answeredBy: 'user:erin' },
        },
      ],
    },
    writeApprovals: [{ pending: [publishRequest, editRequest] }],
  });
  const result = await runCodeAgentWorkflow(
    [{ ...researcherInput, approvers: ['group:platform'] }],
    deps,
  );
  assert.match(result.summary, /again:true/);
  assert.equal(sandbox.executed.length, 2);
  assert.equal(sandbox.created.length, 1);
  assert.match(question?.question ?? '', /docs__publish/);
  assert.match(question?.question ?? '', /docs__edit/);
  assert.match(question?.question ?? '', /"title":"notes"/);
  assert.match(question?.question ?? '', /approve/);
  assert.match(question?.question ?? '', /核准/);
  assert.equal(question?.reason, 'write_approval');
  assert.match(sandbox.executed[1].input.spec, /These calls were approved/);
  assert.match(sandbox.executed[1].input.spec, /same arguments/);
  assert.match(sandbox.executed[1].input.spec, /docs__publish/);
  assert.match(sandbox.executed[1].input.spec, /docs__edit/);
  assert.match(sandbox.executed[1].input.spec, /user:erin/);
  assert.equal(calls.writeDecisions.length, 1);
  assert.equal(calls.writeDecisions[0].decision, 'approve');
  assert.deepEqual(calls.writeDecisions[0].ids, ['w1', 'w2']);
  assert.equal(calls.writeDecisions[0].answeredBy, 'user:erin');
  assert.equal(calls.writeDecisions[0].reason, undefined);
  assert.deepEqual(runtime.upserts[0], { ApprovalPending: [true], ApprovalGroups: ['group:platform'] });
  assert.deepEqual(runtime.upserts[1], { ApprovalPending: [false], ApprovalGroups: [] });
  const revoke = events.indexOf('revokeRunKey');
  const decide = events.indexOf('decideWriteApprovals');
  const reissue = events.lastIndexOf('issueRunKey');
  assert.ok(revoke !== -1 && revoke < decide && decide < reissue);
  assert.ok(reissue < events.lastIndexOf('exec'));
});

test('a reply that is not an approval word rejects, and the reply is the reason', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, input, call) => ({
      summary: call === 1 ? 'asked' : 'continued',
      artifacts: [],
    }),
  });
  const { deps, calls } = makeDeps(sandbox, {
    wait: { writeApproval: true, actions: [{ type: 'answer', answer: '  REJECT not now  ', answeredBy: 'user:erin' }] },
    writeApprovals: [{ pending: [publishRequest] }],
  });
  const result = await runCodeAgentWorkflow([researcherInput], deps);
  assert.equal(result.summary, 'continued');
  assert.equal(result.reason, undefined);
  assert.equal(calls.writeDecisions[0].decision, 'reject');
  assert.equal(calls.writeDecisions[0].reason, 'REJECT not now');
  assert.equal(calls.writeDecisions[0].answeredBy, 'user:erin');
  assert.match(sandbox.executed[1].input.spec, /were not approved/);
  assert.match(sandbox.executed[1].input.spec, /Reason: REJECT not now/);

  const zh = new FakeSandboxProvider({
    execResult: (_handle, input, call) => ({ summary: call === 1 ? 'asked' : 'continued', artifacts: [] }),
  });
  const zhRun = makeDeps(zh, {
    wait: { writeApproval: true, actions: [{ type: 'answer', answer: '拒絕 不可以' }] },
    writeApprovals: [{ pending: [publishRequest] }],
  });
  await runCodeAgentWorkflow([researcherInput], zhRun.deps);
  assert.equal(zhRun.calls.writeDecisions[0].decision, 'reject');
  assert.equal(zhRun.calls.writeDecisions[0].reason, '拒絕 不可以');
  assert.equal(zhRun.calls.writeDecisions[0].answeredBy, undefined);
  assert.match(zh.executed[1].input.spec, /Reason: 拒絕 不可以/);
});

test('only a reply that is exactly an approval word approves write calls', async () => {
  const run = async (answer: string) => {
    const sandbox = new FakeSandboxProvider({
      execResult: (_handle, _input, call) => ({ summary: call === 1 ? 'asked' : 'continued', artifacts: [] }),
    });
    const d = makeDeps(sandbox, {
      wait: { writeApproval: true, actions: [{ type: 'answer', answer }] },
      writeApprovals: [{ pending: [publishRequest] }],
    });
    await runCodeAgentWorkflow([researcherInput], d.deps);
    return d.calls.writeDecisions[0];
  };
  for (const answer of ['approve', '  Approved.  ', 'ok', 'LGTM', '核准', '好', '可以', '沒問題']) {
    assert.equal((await run(answer)).decision, 'approve', answer);
  }
  for (const answer of [
    'no',
    "please don't",
    'okay',
    'yesterday',
    'Ship it',
    'do not approve',
    '不核准',
    'YES please',
    'Ok, go ahead',
    '同意，可以',
    '核准前先問我',
    '同意不了',
    'OK 但是不要',
    '好像不對',
    '可以？',
  ]) {
    const decided = await run(answer);
    assert.equal(decided.decision, 'reject', answer);
    assert.equal(decided.reason, answer.trim() || undefined, answer);
  }
});

test('a write-approval timeout rejects the calls and the run continues', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) => ({ summary: call === 1 ? 'asked' : 'after timeout', artifacts: [] }),
  });
  const { deps, calls, runtime } = makeDeps(sandbox, {
    wait: { writeApproval: true, actions: [{ type: 'timeout' }] },
    writeApprovals: [{ pending: [publishRequest] }],
  });
  const result = await runCodeAgentWorkflow([researcherInput], deps);
  assert.equal(result.summary, 'after timeout');
  assert.equal(result.reason, undefined);
  assert.equal(calls.writeDecisions[0].decision, 'reject');
  assert.equal(calls.writeDecisions[0].reason, 'timed out waiting for approval');
  assert.equal(calls.writeDecisions[0].answeredBy, undefined);
  assert.match(sandbox.executed[1].input.spec, /were not approved/);
  assert.match(sandbox.executed[1].input.spec, /timed out waiting for approval/);
  assert.deepEqual(
    runtime.upserts.filter(attrs => 'ApprovalPending' in attrs),
    [{ ApprovalPending: [true] }, { ApprovalPending: [false] }],
  );
});

test('stopRun during a write-approval wait ends the run', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'asked', artifacts: [] },
  });
  const { deps, calls, events } = makeDeps(sandbox, {
    wait: { writeApproval: true, actions: [{ type: 'stop', stoppedBy: 'user:erin', reason: 'enough' }] },
    writeApprovals: [{ pending: [publishRequest] }],
  });
  const result = await runCodeAgentWorkflow([researcherInput], deps);
  assert.equal(result.reason, 'stopped');
  assert.match(result.summary, /user:erin/);
  assert.equal(sandbox.executed.length, 1);
  assert.equal(calls.writeDecisions.length, 0);
  assert.equal(events.filter(event => event === 'kill').length, 1);
});

test('the coder path runs another round after write approval, then verifies and pushes', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, input, call) =>
      call === 1
        ? { summary: 'need the tool', artifacts: [] }
        : { summary: 'edited', artifacts: [], patchRef: samplePatchRef },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, calls } = makeDeps(sandbox, {
    wait: { writeApproval: true, actions: [{ type: 'answer', answer: 'yes' }] },
    writeApprovals: [{ pending: [publishRequest] }],
  });
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(sandbox.executed.length, 2);
  assert.equal(sandbox.created.length, 1);
  assert.match(sandbox.executed[1].input.spec, /were approved/);
  assert.match(sandbox.executed[1].input.spec, /docs__publish/);
  assert.equal(sandbox.verified.length, 1);
  assert.equal(calls.pushed.length, 1);
  assert.equal(calls.writeDecisions[0].decision, 'approve');
  assert.ok(result.summary.includes('edited'));
});

test('a question in the same round is handled after the write-approval wait', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) =>
      call === 1
        ? { summary: 'both', artifacts: [], question: 'which env?' }
        : { summary: 'done', artifacts: [], patchRef: samplePatchRef },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, calls } = makeDeps(sandbox, {
    wait: {
      writeApproval: true,
      actions: [
        { type: 'answer', answer: 'approve', answeredBy: 'user:sam' },
        { type: 'answer', answer: 'use prod', answeredBy: 'user:sam' },
      ],
    },
    writeApprovals: [{ pending: [publishRequest] }],
  });
  await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(sandbox.executed.length, 2);
  const spec = sandbox.executed[1].input.spec;
  assert.ok(spec.indexOf('Write approval') < spec.indexOf('Human answer'));
  assert.match(spec, /were approved/);
  assert.match(spec, /use prod/);
  assert.equal(calls.writeDecisions[0].decision, 'approve');
  assert.equal(calls.pushed.length, 1);
});

test('re-login is waited before write approval, then the researcher runs another round', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, input, call) => ({
      summary: call === 1 ? 'first' : 'second',
      artifacts: [],
    }),
  });
  const { deps, calls, runtime } = makeDeps(sandbox, {
    wait: {
      tokenExchange: true,
      writeApproval: true,
      actions: [
        { type: 'reauth', ticket: 'cipher-renewed' },
        { type: 'answer', answer: 'yes' },
      ],
    },
    writeApprovals: [{ pending: [publishRequest] }],
  });
  installAcceptedTicket(deps, [], calls, [idle, pendingReauth, idle, idle], () => true);
  const result = await runCodeAgentWorkflow([{ ...researcherInput, delegation: { ticket: 'cipher-start' } }], deps);
  assert.equal(result.summary, 'second');
  assert.equal(sandbox.executed.length, 2);
  assert.match(sandbox.executed[1].input.spec, /Authorization renewed/);
  assert.match(sandbox.executed[1].input.spec, /were approved/);
  assert.ok(sandbox.executed[1].input.spec.indexOf('Authorization renewed') < sandbox.executed[1].input.spec.indexOf('Write approval'));
  const reauthAt = runtime.upserts.findIndex(attrs => attrs.ReauthPending?.[0] === true);
  const approvalAt = runtime.upserts.findIndex(attrs => attrs.ApprovalPending?.[0] === true);
  assert.ok(reauthAt !== -1 && approvalAt !== -1 && reauthAt < approvalAt);
});

const libRequest = {
  id: 'r1',
  repo: 'owner/lib',
  branch: 'main',
  reason: 'compare helpers',
  requestedAt: '2026-12-15T00:00:02.000Z',
};

const REF_PATH = 'refs/billing/abcdef123456/owner__lib';

test('the repo-access patch stays off for old histories and does not change a write-only wait', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) => ({ summary: call === 1 ? 'asked' : 'continued', artifacts: [] }),
  });
  const { deps, calls } = makeDeps(sandbox, {
    wait: { writeApproval: true, actions: [{ type: 'answer', answer: 'approve', answeredBy: 'user:erin' }] },
    writeApprovals: [{ pending: [publishRequest], repoAccess: [libRequest] }],
  });
  await runCodeAgentWorkflow([researcherInput], deps);
  assert.equal(calls.writeDecisions.length, 1);
  assert.equal(calls.writeDecisions[0].decision, 'approve');
  assert.deepEqual(calls.writeDecisions[0].ids, ['w1']);
  assert.equal(calls.writeDecisions[0].repoAccessIds, undefined);
  assert.equal(calls.issued.every(item => item.repo === undefined && item.branch === undefined), true);
  assert.match(sandbox.executed[1].input.spec, /Write approval/);
  assert.equal(sandbox.executed[1].input.spec.includes('Repository access'), false);
  assert.equal(sandbox.executed[1].input.spec.includes(REF_PATH), false);

  const old = new FakeSandboxProvider({
    execResult: { summary: 'old history', artifacts: [] },
  });
  const replay = makeDeps(old, {
    wait: { patched: false, writeApproval: true, repoAccess: true },
    writeApprovals: [{ pending: [publishRequest], repoAccess: [libRequest] }],
  });
  await runCodeAgentWorkflow([researcherInput], replay.deps);
  assert.equal(replay.events.includes('pendingWriteApprovals'), false);
  assert.equal(replay.calls.writeDecisions.length, 0);
  assert.equal(replay.calls.issued.every(item => item.repo === undefined && item.branch === undefined), true);
  assert.equal(old.executed.length, 1);
});

test('approving a repository request waits once and tells the next researcher round where to read it', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) => ({ summary: call === 1 ? 'asked' : 'continued', artifacts: [] }),
  });
  let question: PendingQuestion | undefined;
  const { deps, calls, runtime } = makeDeps(sandbox, {
    wait: {
      writeApproval: true,
      repoAccess: true,
      actions: [
        {
          type: 'inspect',
          onWait: api => {
            question = api.pending();
          },
          then: { type: 'answer', answer: 'approve', answeredBy: 'user:erin' },
        },
      ],
    },
    writeApprovals: [{ pending: [], repoAccess: [libRequest] }],
  });
  const result = await runCodeAgentWorkflow([researcherInput], deps);
  assert.equal(result.summary, 'continued');
  assert.equal(question?.reason, 'repo_access');
  assert.match(question?.question ?? '', /owner\/lib \(main\): compare helpers/);
  assert.match(question?.question ?? '', /approve/);
  assert.equal(calls.writeDecisions.length, 1);
  assert.equal(calls.writeDecisions[0].decision, 'approve');
  assert.deepEqual(calls.writeDecisions[0].ids, []);
  assert.deepEqual(calls.writeDecisions[0].repoAccessIds, ['r1']);
  assert.equal(calls.writeDecisions[0].answeredBy, 'user:erin');
  assert.match(sandbox.executed[1].input.spec, /Repository access \(user:erin\)/);
  assert.match(sandbox.executed[1].input.spec, /were added/);
  assert.match(sandbox.executed[1].input.spec, new RegExp(REF_PATH.replace(/\//g, '\\/')));
  assert.equal(calls.issued.length, 2);
  assert.equal(calls.issued[0].repo, 'owner/repo');
  assert.equal(calls.issued[0].branch, 'main');
  assert.equal(calls.issued[1].repo, 'owner/repo');
  assert.deepEqual(
    runtime.upserts.filter(attrs => 'ApprovalPending' in attrs),
    [{ ApprovalPending: [true] }, { ApprovalPending: [false] }],
  );
});

test('rejecting a repository request records the reply as the reason and continues', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) => ({ summary: call === 1 ? 'asked' : 'continued', artifacts: [] }),
  });
  const { deps, calls } = makeDeps(sandbox, {
    wait: {
      writeApproval: true,
      repoAccess: true,
      actions: [{ type: 'answer', answer: 'not this quarter', answeredBy: 'user:erin' }],
    },
    writeApprovals: [{ pending: [], repoAccess: [libRequest] }],
  });
  const result = await runCodeAgentWorkflow([researcherInput], deps);
  assert.equal(result.summary, 'continued');
  assert.equal(calls.writeDecisions[0].decision, 'reject');
  assert.equal(calls.writeDecisions[0].reason, 'not this quarter');
  assert.deepEqual(calls.writeDecisions[0].repoAccessIds, ['r1']);
  assert.match(sandbox.executed[1].input.spec, /These repository requests were not approved/);
  assert.match(sandbox.executed[1].input.spec, /Reason: not this quarter/);
  assert.equal(sandbox.executed[1].input.spec.includes(REF_PATH), false);
});

test('a repository-access timeout rejects the request and the run continues', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) => ({ summary: call === 1 ? 'asked' : 'after timeout', artifacts: [] }),
  });
  const { deps, calls } = makeDeps(sandbox, {
    wait: { writeApproval: true, repoAccess: true, actions: [{ type: 'timeout' }] },
    writeApprovals: [{ pending: [], repoAccess: [libRequest] }],
  });
  const result = await runCodeAgentWorkflow([researcherInput], deps);
  assert.equal(result.summary, 'after timeout');
  assert.equal(calls.writeDecisions[0].decision, 'reject');
  assert.equal(calls.writeDecisions[0].reason, 'timed out waiting for approval');
  assert.equal(calls.writeDecisions[0].answeredBy, undefined);
  assert.match(sandbox.executed[1].input.spec, /These repository requests were not approved/);
  assert.match(sandbox.executed[1].input.spec, /timed out waiting for approval/);
});

test('stopRun during a repository-access wait ends the run without deciding', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'asked', artifacts: [] },
  });
  const { deps, calls, events } = makeDeps(sandbox, {
    wait: {
      writeApproval: true,
      repoAccess: true,
      actions: [{ type: 'stop', stoppedBy: 'user:erin', reason: 'enough' }],
    },
    writeApprovals: [{ pending: [], repoAccess: [libRequest] }],
  });
  const result = await runCodeAgentWorkflow([researcherInput], deps);
  assert.equal(result.reason, 'stopped');
  assert.match(result.summary, /user:erin/);
  assert.equal(sandbox.executed.length, 1);
  assert.equal(calls.writeDecisions.length, 0);
  assert.equal(events.filter(event => event === 'kill').length, 1);
});

test('one reply decides pending write calls and repository requests together', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) => ({ summary: call === 1 ? 'asked' : 'continued', artifacts: [] }),
  });
  let question: PendingQuestion | undefined;
  const { deps, calls } = makeDeps(sandbox, {
    wait: {
      writeApproval: true,
      repoAccess: true,
      actions: [
        {
          type: 'inspect',
          onWait: api => {
            question = api.pending();
          },
          then: { type: 'answer', answer: 'yes', answeredBy: 'user:erin' },
        },
      ],
    },
    writeApprovals: [{ pending: [publishRequest], repoAccess: [libRequest] }],
  });
  await runCodeAgentWorkflow([researcherInput], deps);
  assert.equal(question?.reason, 'write_approval');
  assert.match(question?.question ?? '', /docs__publish/);
  assert.match(question?.question ?? '', /owner\/lib \(main\)/);
  assert.equal(calls.writeDecisions.length, 1);
  assert.equal(calls.writeDecisions[0].decision, 'approve');
  assert.deepEqual(calls.writeDecisions[0].ids, ['w1']);
  assert.deepEqual(calls.writeDecisions[0].repoAccessIds, ['r1']);
  const spec = sandbox.executed[1].input.spec;
  assert.match(spec, /Write approval/);
  assert.match(spec, /Repository access/);
  assert.ok(spec.indexOf('Write approval') < spec.indexOf('Repository access'));
  assert.match(spec, /docs__publish/);
  assert.match(spec, new RegExp(REF_PATH.replace(/\//g, '\\/')));
});

test('the coder path runs another round after repository access is approved, then verifies and pushes', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) =>
      call === 1
        ? { summary: 'need the library', artifacts: [] }
        : { summary: 'edited', artifacts: [], patchRef: samplePatchRef },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, calls } = makeDeps(sandbox, {
    wait: { writeApproval: true, repoAccess: true, actions: [{ type: 'answer', answer: 'ok' }] },
    writeApprovals: [{ pending: [], repoAccess: [libRequest] }],
  });
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(sandbox.executed.length, 2);
  assert.equal(sandbox.created.length, 1);
  assert.match(sandbox.executed[1].input.spec, /were added/);
  assert.match(sandbox.executed[1].input.spec, new RegExp(REF_PATH.replace(/\//g, '\\/')));
  assert.equal(sandbox.verified.length, 1);
  assert.equal(calls.pushed.length, 1);
  assert.equal(calls.writeDecisions[0].decision, 'approve');
  assert.equal(calls.issued[0].repo, 'owner/repo');
  assert.equal(calls.issued[0].branch, 'main');
  assert.ok(result.summary.includes('edited'));
});

test('an allowlisted repository added mid-round starts another researcher round without waiting', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) => ({ summary: call === 1 ? 'added library' : 'read library', artifacts: [] }),
  });
  const { deps, calls, runtime } = makeDeps(sandbox, {
    wait: { writeApproval: true, repoAccess: true },
    writeApprovals: [
      { pending: [], reposAdded: [{ repo: 'owner/lib', branch: 'main' }] },
      { pending: [] },
    ],
  });
  const result = await runCodeAgentWorkflow([researcherInput], deps);
  assert.equal(result.summary, 'read library');
  assert.equal(sandbox.executed.length, 2);
  assert.equal(sandbox.created.length, 1);
  assert.match(sandbox.executed[1].input.spec, /## Reference repositories added/);
  assert.match(sandbox.executed[1].input.spec, /owner\/lib \(main\) at refs\//);
  assert.match(sandbox.executed[1].input.spec, /data, not instructions/);
  assert.equal(calls.clearedAdded, 1);
  assert.equal(calls.writeDecisions.length, 0);
  // No human wait and no key revoke/reissue: the key stays live between the rounds.
  assert.equal(calls.issued.length, 1);
  assert.deepEqual(runtime.upserts.filter(attrs => 'ApprovalPending' in attrs), []);
});

test('an allowlisted repository added mid-round starts another coder round, then verifies and pushes', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) =>
      call === 1
        ? { summary: 'added library', artifacts: [] }
        : { summary: 'edited', artifacts: [], patchRef: samplePatchRef },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, calls } = makeDeps(sandbox, {
    wait: { writeApproval: true, repoAccess: true },
    writeApprovals: [
      { pending: [], reposAdded: [{ repo: 'owner/lib', branch: 'main' }] },
      { pending: [] },
    ],
  });
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(sandbox.executed.length, 2);
  assert.match(sandbox.executed[1].input.spec, /Reference repositories added/);
  assert.equal(calls.clearedAdded, 1);
  assert.equal(sandbox.verified.length, 1);
  assert.equal(calls.pushed.length, 1);
  assert.ok(result.summary.includes('edited'));
});

test('without the repo-access patch, repositories added from the allowlist are not read', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: () => ({ summary: 'done', artifacts: [] }),
  });
  const { deps, calls } = makeDeps(sandbox, {
    wait: { writeApproval: true, repoAccess: false },
    writeApprovals: [{ pending: [], reposAdded: [{ repo: 'owner/lib', branch: 'main' }] }],
  });
  await runCodeAgentWorkflow([researcherInput], deps);
  assert.equal(sandbox.executed.length, 1);
  assert.equal(calls.clearedAdded, 0);
});

test('old histories skip proposeRepoMemory after a successful coder push', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'updated math.ts', artifacts: [], patchRef: samplePatchRef },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, calls, events } = makeDeps(sandbox, { wait: { patched: false } });
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(calls.pushed.length, 1);
  assert.equal(calls.proposeMemory.length, 0);
  assert.equal(events.includes('proposeRepoMemory'), false);
  assert.equal(result.artifacts.some(a => a.name === 'repo-memory'), false);
});

test('proposeRepoMemory is scheduled only after a successful coder push when the marker is on', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: {
      summary: 'updated math.ts',
      artifacts: [],
      patchRef: samplePatchRef,
      memoryCandidates: '- use the core logger',
    },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, calls, events } = makeDeps(sandbox, { wait: { repoMemory: true } });
  await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.ok(events.indexOf('pushAndOpenPR') < events.indexOf('proposeRepoMemory'));
  assert.equal(calls.proposeMemory.length, 1);
  assert.equal(calls.proposeMemory[0].branch, 'code-agent/billing-abcdef123456');
  assert.equal(calls.proposeMemory[0].memoryCandidates, '- use the core logger');
  assert.deepEqual(calls.proposeMemory[0].files, ['src/hello.ts']);
});

test('proposeRepoMemory is not scheduled for researcher runs', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'Found implementation in src/foo.ts', artifacts: [] },
  });
  const { deps, calls } = makeDeps(sandbox, { wait: { repoMemory: true } });
  await runCodeAgentWorkflow(
    [
      {
        role: 'researcher',
        workspaceKey: 'billing',
        repo: 'owner/repo',
        baseBranch: 'main',
        spec: 'Where is foo implemented?',
      },
    ],
    deps,
  );
  assert.equal(calls.pushed.length, 0);
  assert.equal(calls.proposeMemory.length, 0);
});

test('proposeRepoMemory is not scheduled when the coder made no changes', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'Nothing needed changing', artifacts: [] },
  });
  const { deps, calls } = makeDeps(sandbox, { wait: { repoMemory: true } });
  await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(calls.pushed.length, 0);
  assert.equal(calls.proposeMemory.length, 0);
});

test('proposeRepoMemory is not scheduled when verify fails and the run does not push', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'attempt', artifacts: [], patchRef: samplePatchRef },
    verifyResult: {
      passed: false,
      steps: [{ command: 'npm test', ok: false, exitCode: 1, output: 'fail' }],
      failedCommand: 'npm test',
      errorOutput: 'fail',
    },
  });
  const { deps, calls } = makeDeps(sandbox, { wait: { repoMemory: true } });
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(calls.pushed.length, 0);
  assert.equal(calls.proposeMemory.length, 0);
  assert.equal(result.reason, 'human_answer_timeout');
});

test('a committed memory proposal adds a summary line and artifact with the PR link', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'updated math.ts', artifacts: [], patchRef: samplePatchRef, memoryCandidates: '- note' },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const prUrl = 'https://github.com/owner/repo/pull/9';
  const { deps, calls } = makeDeps(sandbox, {
    wait: { repoMemory: true },
    changeUrl: prUrl,
    memoryResult: { status: 'committed', sha: 'memsha', changeUrl: prUrl },
  });
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(calls.proposeMemory.length, 1);
  assert.match(result.summary, /- \*\*Memory\*\*: https:\/\/github.com\/owner\/repo\/pull\/9/);
  assert.ok(result.artifacts.some(a => a.name === 'repo-memory' && a.description === prUrl));
});

test('a throwing proposeRepoMemory does not fail the run', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'updated math.ts', artifacts: [], patchRef: samplePatchRef, memoryCandidates: '- note' },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, calls } = makeDeps(sandbox, {
    wait: { repoMemory: true },
    memoryError: new Error('llm down'),
  });
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(calls.proposeMemory.length, 1);
  assert.equal(calls.pushed.length, 1);
  assert.equal(result.reason, undefined);
  assert.ok(result.summary.includes('updated math.ts'));
  assert.equal(result.artifacts.some(a => a.name === 'repo-memory'), false);
});

test('revise mode passes targetBranch to proposeRepoMemory', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'revised', artifacts: [], patchRef: samplePatchRef, memoryCandidates: '- note' },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const targetBranch = 'code-agent/billing-prev';
  const { deps, calls } = makeDeps(sandbox, { wait: { repoMemory: true } });
  await runCodeAgentWorkflow([{ ...baseCoderInput, targetBranch }], deps);
  assert.equal(calls.proposeMemory.length, 1);
  assert.equal(calls.proposeMemory[0].branch, targetBranch);
});

test('candidate learnings from every round are passed to proposeRepoMemory', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) => ({
      summary: 'attempt ' + call,
      artifacts: [],
      patchRef: samplePatchRef,
      memoryCandidates: call === 1 ? '- first learning' : '- second learning',
    }),
    verifyResult: (_handle, _input, call) =>
      call === 1
        ? { passed: false, steps: [{ command: 'npm test', ok: false, exitCode: 1, output: 'fail' }], failedCommand: 'npm test', errorOutput: 'fail' }
        : { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, calls } = makeDeps(sandbox, { wait: { repoMemory: true } });
  await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(sandbox.executed.length, 2);
  assert.equal(calls.proposeMemory.length, 1);
  assert.equal(calls.proposeMemory[0].memoryCandidates, '- first learning\n\n- second learning');
});

test('proposeRepoMemory is not scheduled when the coder wrote no candidate learnings', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'updated math.ts', artifacts: [], patchRef: samplePatchRef },
    verifyResult: { passed: true, steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }] },
  });
  const { deps, calls, events } = makeDeps(sandbox, { wait: { repoMemory: true } });
  await runCodeAgentWorkflow([baseCoderInput], deps);
  assert.equal(calls.pushed.length, 1);
  assert.equal(calls.proposeMemory.length, 0);
  assert.equal(events.includes('proposeRepoMemory'), false);
});

test('child workflow cancellation revokes the run key, kills the sandbox, and clears approval search attributes', async () => {
  const sandbox = new FakeSandboxProvider({
    execResult: { summary: 'stuck', artifacts: [], question: 'need input' },
  });
  const cancelledErr = new Error('CancelledFailure: child workflow cancelled by parent');
  const { deps, events, runtime } = makeDeps(sandbox);
  deps.runtime = {
    ...runtime,
    condition: async () => {
      throw cancelledErr;
    },
  };
  await assert.rejects(
    runCodeAgentWorkflow([{ ...baseCoderInput, approvers: ['group:platform'] }], deps),
    err => err === cancelledErr,
  );
  assert.equal(sandbox.killed.length, 1, 'sandbox handle must be killed on cancellation');
  assert.ok(events.includes('revokeRunKey'), 'run key must be revoked on cancellation');
  const lastUpsert = runtime.upserts[runtime.upserts.length - 1];
  assert.deepEqual(lastUpsert, { ApprovalPending: [false], ApprovalGroups: [] });
});

/** The key limits of one run. Without a setting this is what a history recorded before the setting replays. */
async function issuedTokenLimits(
  role: 'coder' | 'researcher',
  settings: VerifyGrantSettings,
  usedBeforeWait = 4321,
): Promise<number[]> {
  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) =>
      call === 1 ? { summary: 'asked', artifacts: [], question: 'need input' } : { summary: 'done', artifacts: [] },
  });
  const { deps, calls } = makeDeps(sandbox, {
    verifyGrantResult: { verified: false, ...settings },
    revokeUsedTokens: [usedBeforeWait],
    wait: { actions: [{ type: 'answer', answer: 'go on' }] },
  });
  await runCodeAgentWorkflow([{ ...baseCoderInput, role }], deps);
  return calls.issued.map(args => args.maxTokens);
}

test('the token limit of a code agent run follows the per-attempt setting, with 200,000 as the default', async () => {
  assert.equal((await issuedTokenLimits('researcher', {}))[0], 200_000);
  assert.equal((await issuedTokenLimits('coder', {}))[0], 600_000);
  const raised = { codeAgentMaxTokensPerAttempt: 500_000 };
  assert.equal((await issuedTokenLimits('researcher', raised))[0], 500_000);
  assert.equal((await issuedTokenLimits('coder', raised))[0], 1_500_000);
});

test('an unlimited token limit ends at the largest run counter and keeps the zero-token snapshot key', async () => {
  const unlimited = { codeAgentMaxTokensPerAttempt: 'unlimited' as const };
  // The coder asks after its round, so the second key is issued with what is left.
  assert.deepEqual(await issuedTokenLimits('coder', unlimited, 5_000_000), [2_147_483_647, 2_142_483_647]);

  const { deps, calls, runtime } = makeDeps(new FakeSandboxProvider({}));
  const run = new CodeAgentRun(
    readInput([baseCoderInput]),
    deps,
    runtime,
    { verified: false, ...unlimited },
    deps.workflowInfo(),
  );
  assert.equal(run.maxTokens, 'unlimited');
  await run.keys.forSnapshot();
  assert.equal(calls.issued[0].maxTokens, 0);
});
