import { strict as assert } from 'node:assert';
import { after, before, test } from 'node:test';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker, type WorkflowBundleWithSourceMap } from '@temporalio/worker';
import { ORCHESTRATOR_QUEUE, type AgentResult, type PrepareInput, type RunAgentInput, type SnapshotWorkspaceInput, type SnapshotWorkspaceResult, type VerifyInput, type VerifyResult } from './config';
import {
  addStep,
  appendMessage,
  approveStep,
  delegationStatus,
  quotaState,
  quotaWorkflowIdFor,
  stopDelegation,
  type DelegationFinalResult,
  type DelegationWorkflowInput,
  type WorkflowContract,
} from './delegationTypes';
import { orchestratorActivities } from './orchestrator/activities';
import { createTemporalQuotaClient, parseDelegationConfig } from './orchestrator/delegationActivities';
import { encryptTicket } from './orchestrator/mcp/ticket';
import { TokenExchangeService, type TokenExchangeAdapter } from './orchestrator/mcp/tokenExchange';
import { createMemoryOrchestratorStores } from './orchestrator/store/memory';
import { WorkspaceService } from './orchestrator/workspace';
import type { SandboxHandle } from './sandbox/provider';

const EXCHANGE_KEY = Buffer.alloc(32, 0x55);

function fakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function makeOfflineTicket(workflowId: string, owner: string, refreshToken: string): string {
  return encryptTicket(
    EXCHANGE_KEY,
    {
      alg: 'dir',
      enc: 'A256GCM',
      workflowId,
      requestedBy: owner,
      exp: Math.floor(Date.now() / 1000) + 24 * 3600,
      trigger: 'user',
    },
    { refreshToken },
  );
}

const ECHO_CONTRACT: WorkflowContract = {
  version: '1.0.0',
  operations: [
    {
      name: 'execute',
      inputSchema: {
        type: 'object',
        required: ['label'],
        properties: {
          label: { type: 'string', minLength: 1 },
          sleepMs: { type: 'number', minimum: 0 },
          shouldFail: { type: 'boolean' },
          loseWorkspace: { type: 'boolean' },
          badOutput: { type: 'boolean' },
          usedTokens: { type: 'integer', minimum: 0 },
          toolCalls: { type: 'integer', minimum: 0 },
          workspace: { type: 'object' },
          delegation: { type: 'object' },
        },
      },
      outputSchema: {
        type: 'object',
        required: ['summary', 'usedTokens', 'toolCalls'],
        properties: {
          summary: { type: 'string' },
          usedTokens: { type: 'integer', minimum: 0 },
          toolCalls: { type: 'integer', minimum: 0 },
          receivedWorkspace: {},
          receivedDelegation: {},
        },
      },
    },
  ],
};

let workflowBundle: WorkflowBundleWithSourceMap;

before(async () => {
  workflowBundle = await bundleWorkflowCode({
    workflowsPath: require.resolve('./delegation.testWorkflows'),
  });
});

after(async () => {});

async function withWorker<T>(
  options: {
    onExec?: (handle: SandboxHandle, input: Omit<RunAgentInput, 'path'>) => Promise<AgentResult> | AgentResult;
    onDeliver?: (args: {
      runId: string;
      owner: string;
      result: DelegationFinalResult;
      env: TestWorkflowEnvironment;
    }) => Promise<void> | void;
    onRevoke?: (runId: string) => void;
    revokeTokensPerCall?: number;
    toolCallsPerRun?: () => number;
    snapshotThrows?: boolean;
  },
  fn: (ctx: {
    env: TestWorkflowEnvironment;
    stores: ReturnType<typeof createMemoryOrchestratorStores>;
    workspaces: WorkspaceService;
    sandboxSpecs: string[];
    sandboxPayloads: unknown[];
    eventLog: string[];
    revokedOfflineTokens: string[];
    snapshotsTaken: number;
    taskQueue: string;
  }) => Promise<T>,
): Promise<T> {
  const env = await TestWorkflowEnvironment.createTimeSkipping();
  const taskQueue = ORCHESTRATOR_QUEUE;
  const stores = createMemoryOrchestratorStores();
  const workspaces = new WorkspaceService({
    workspaces: stores.workspaces,
    patches: stores.patches,
    config: { leaseTtlMs: 120_000, leaseHeartbeatMs: 30_000 },
  });
  const revokedOfflineTokens: string[] = [];
  const eventLog: string[] = [];
  const sandboxSpecs: string[] = [];
  const sandboxPayloads: unknown[] = [];
  let snapshotsTaken = 0;
  let rotateSeq = 0;

  const adapter: TokenExchangeAdapter = {
    async refreshToken() {
      rotateSeq += 1;
      return {
        accessToken: fakeJwt({ sub: 'user:default/alice', exp: Math.floor(Date.now() / 1000) + 3600 }),
        refreshToken: `SECRET_ROTATED_RT_${rotateSeq}`,
        expiresIn: 3600,
      };
    },
    async exchangeToken() {
      throw new Error('unused');
    },
    async exchangeSecondaryToken() {
      return {
        token: fakeJwt({ sub: 'user:default/alice', scope: 'backstage-actions:read backstage-actions:write' }),
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    },
    async revokeToken(rt) {
      revokedOfflineTokens.push(rt);
      eventLog.push(`revokeToken:${rt}`);
    },
  };

  const exchange = new TokenExchangeService({
    config: { key: EXCHANGE_KEY, refreshIntervalMs: 60_000, ticketLifetimeSeconds: 300 },
    adapter,
    runs: stores.runs,
  });

  const baseActivities = orchestratorActivities(
    undefined,
    'http://orchestrator:8080/v1',
    {
      async verify(args) {
        return {
          verified: true,
          jti: `jti-${args.runId}`,
          requestedBy: args.requestedBy ?? 'user:default/alice',
          approvedBy: args.approvedBy ?? 'user:default/alice',
          expiresAt: '2099-01-01T00:00:00Z',
        };
      },
    },
    stores.patches,
    undefined,
    {},
    undefined,
    stores.runs,
    exchange,
    undefined,
    workspaces,
    {
      runStore: stores.runs,
      exchange,
      mcpCalls: stores.mcpCalls,
      quotaClient: createTemporalQuotaClient(env.client),
      config: parseDelegationConfig({
        DELEGATION_BACKSTAGE_BASE_URL: 'http://backstage.test:7007',
      }),
      fetchImpl: (async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { input: { delegationId: string; owner: string } };
        eventLog.push(`deliverHttp:${parsed.input.delegationId}`);
        return new Response(JSON.stringify({ output: { ok: true } }), { status: 200 });
      }) as typeof fetch,
    },
  );

  let issuedSeq = 0;
  let accumulatedTokens = 0;
  const activities = {
    ...baseActivities,
    async issueRunKey(_args: Parameters<typeof baseActivities.issueRunKey>[0]) {
      issuedSeq += 1;
      return { key: `rk-test-${issuedSeq}`, baseUrl: 'http://orchestrator:8080/v1' };
    },
    async revokeRunKey() {
      accumulatedTokens += options.revokeTokensPerCall ?? 100;
      return { usedTokens: accumulatedTokens };
    },
    async runToolCallCount() {
      return { calls: options.toolCallsPerRun ? options.toolCallsPerRun() : 1, bytes: 0 };
    },
    async deliverDelegationResult(args: Parameters<typeof baseActivities.deliverDelegationResult>[0]) {
      eventLog.push(`deliverStart:${args.result.delegationId}`);
      if (options.onDeliver) {
        await options.onDeliver({ runId: args.runId, owner: args.owner, result: args.result, env });
      }
      return baseActivities.deliverDelegationResult(args);
    },
    async revokeDelegationAuth(args: { runId: string }) {
      eventLog.push(`revokeAuth:${args.runId}`);
      options.onRevoke?.(args.runId);
      return baseActivities.revokeDelegationAuth(args);
    },
    async testSandboxCreate(input: PrepareInput): Promise<SandboxHandle> {
      sandboxPayloads.push(input);
      return {
        id: 'sb-1',
        path: '/workspace/sessions/alice/chain',
        sha: 'abc123',
        sandboxQueue: 'agent-sandbox-0',
      };
    },
    async testSandboxExec(handle: SandboxHandle, input: Omit<RunAgentInput, 'path'>): Promise<AgentResult> {
      sandboxPayloads.push({ handle, input });
      sandboxSpecs.push(input.spec);
      if (options.onExec) return options.onExec(handle, input);
      return { summary: 'agent ok', artifacts: [], sessionId: 'ses_chain_1' };
    },
    async testSandboxVerify(_handle: SandboxHandle, _input: Omit<VerifyInput, 'path'>): Promise<VerifyResult> {
      return { passed: true, steps: [] };
    },
    async testSandboxSnapshot(
      _handle: SandboxHandle,
      input: Omit<SnapshotWorkspaceInput, 'path'>,
    ): Promise<SnapshotWorkspaceResult> {
      sandboxPayloads.push(input);
      if (options.snapshotThrows) throw new Error('snapshot boom');
      snapshotsTaken += 1;
      const patchRef = await stores.patches.save(Buffer.from(`snap-${snapshotsTaken}`));
      return {
        patchRef,
        kind: 'scratch',
        opencodeSessionId: input.sessionId,
        compression: 'gzip',
        createdAt: Date.now(),
      };
    },
    async testSandboxKill(_handle: SandboxHandle): Promise<void> {},
  };

  const worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue,
    workflowBundle,
    activities,
  });

  try {
    return await worker.runUntil(() =>
      fn({
        env,
        stores,
        workspaces,
        sandboxSpecs,
        sandboxPayloads,
        eventLog,
        revokedOfflineTokens,
        get snapshotsTaken() {
          return snapshotsTaken;
        },
        taskQueue,
      }),
    );
  } finally {
    await stores.close();
    await env.teardown();
  }
}

test('delegationWorkflow: invokeTarget + contract check + validated addStep/appendMessage + Event History has zero plaintext offline token + deliver before revoke', async () => {
  const SECRET_OFFLINE_TOKEN = 'SECRET_OFFLINE_TOKEN_NEVER_LEAK_777';
  const workflowId = 'wf-delegation-happy-1';
  let statusSeenDuringDelivery: boolean | undefined;

  await withWorker(
    {
      onDeliver: async ({ env }) => {
        const snap = await env.client.workflow.getHandle(workflowId).query(delegationStatus);
        statusSeenDuringDelivery = snap.resultFinalized;
      },
    },
    async ctx => {
      const ticket = makeOfflineTicket(workflowId, 'user:default/alice', SECRET_OFFLINE_TOKEN);
      const input: DelegationWorkflowInput = {
        delegationId: workflowId,
        owner: 'user:default/alice',
        workspaceKey: 'alice',
        brief: {
          instructions: 'Investigate service health and run echo check',
          userMessage: 'Please check service health',
        },
        delegation: {
          requestedBy: 'user:default/alice',
          ticket,
        },
        limits: {
          denyEntities: ['temporalworkflow:default/forbidden-*'],
        },
        steps: [
          {
            id: 's1',
            title: 'Agent triage',
            kind: 'agent',
            instructions: 'Inspect workspace',
            requiresApproval: true,
          },
          {
            id: 's2',
            title: 'Invoke echo child',
            kind: 'workflow',
            entityRef: 'temporalworkflow:default/echo',
            target: {
              entityRef: 'temporalworkflow:default/echo',
              workflowType: 'echoChildWorkflow',
              taskQueue: ctx.taskQueue,
              contract: ECHO_CONTRACT,
              passWorkspaceLease: true,
            },
            input: { label: 'hello-child', usedTokens: 250, toolCalls: 3 },
          },
        ],
        resultDelivery: { conversationId: 'conv-alice-main' },
      };

      const handle = await ctx.env.client.workflow.start('delegationWorkflow', {
        taskQueue: ctx.taskQueue,
        workflowId,
        args: [input],
      });

      // Wait until s1 is waiting for approval.
      while (true) {
        const snap = await handle.query(delegationStatus);
        if (snap.waitingForApproval?.stepId === 's1') break;
        await new Promise(r => setTimeout(r, 20));
      }

      const matchesCause = (re: RegExp) => (err: unknown) => {
        const msg = (err as { cause?: { message?: string } })?.cause?.message ?? String(err);
        return re.test(msg);
      };

      // Validator checks on addStep: missing DoD, missing entityRef, and denied entity must all be rejected!
      await assert.rejects(
        handle.executeUpdate(addStep, {
          args: [
            {
              step: {
                id: 'bad-no-dod',
                title: 'Missing DoD',
                kind: 'agent',
                entityRef: 'temporalworkflow:default/allowed',
                instructions: 'do something',
              },
            },
          ],
        }),
        matchesCause(/Definition of Done/),
      );
      await assert.rejects(
        handle.executeUpdate(addStep, {
          args: [
            {
              step: {
                id: 'bad-no-entity',
                title: 'Missing entityRef',
                kind: 'agent',
                dod: 'verify output',
                instructions: 'do something',
              },
            },
          ],
        }),
        matchesCause(/entityRef/),
      );
      await assert.rejects(
        handle.executeUpdate(addStep, {
          args: [
            {
              step: {
                id: 'bad-denied',
                title: 'Denied entity',
                kind: 'agent',
                entityRef: 'temporalworkflow:default/forbidden-deploy',
                dod: 'deploy',
                instructions: 'deploy now',
              },
            },
          ],
        }),
        matchesCause(/blocked by the frozen deny list/),
      );

      // Valid self-added step with DoD + allowed entityRef succeeds!
      const added = await handle.executeUpdate(addStep, {
        args: [
          {
            step: {
              id: 's3',
              title: 'Follow-up agent note',
              kind: 'agent',
              entityRef: 'temporalworkflow:default/code-agent',
              dod: 'summarize findings',
              instructions: 'Summarize step 2 output',
            },
          },
        ],
      });
      assert.equal(added.accepted, true);
      assert.equal(added.totalSteps, 3);

      // Blank appendMessage rejected; verbatim message accepted!
      await assert.rejects(handle.executeUpdate(appendMessage, { args: [{ message: '   ' }] }), matchesCause(/non-empty/));
      const msgRes = await handle.executeUpdate(appendMessage, {
        args: [{ message: 'Also check latency p99 verbatim!', from: 'user:default/alice' }],
      });
      assert.equal(msgRes.totalMessages, 1);

      // Approve s1 (and verify a second approveStep is rejected by validator so it executes at most once!).
      const approved = await handle.executeUpdate(approveStep, {
        args: [{ stepId: 's1', decision: 'approve', decidedBy: 'user:default/alice' }],
      });
      assert.equal(approved.accepted, true);
      await assert.rejects(
        handle.executeUpdate(approveStep, {
          args: [{ stepId: 's1', decision: 'approve', decidedBy: 'user:default/alice' }],
        }),
        matchesCause(/not currently waiting|already been decided/),
      );

      const result = (await handle.result()) as DelegationFinalResult;
      assert.equal(result.status, 'completed');
      assert.equal(result.steps.length, 3);
      assert.equal(result.resultDelivered, true);
      assert.equal(statusSeenDuringDelivery, true, 'resultFinalized must be true BEFORE deliverDelegationResult runs');

      // Verify verbatim message reached sandbox agent spec!
      assert.ok(ctx.sandboxSpecs.some(spec => spec.includes('Also check latency p99 verbatim!')));

      // Verify child workflow received parent workspace lease + existingHandle!
      const childOut = result.steps[1].output as { receivedWorkspace?: { workspaceId?: string; leaseId?: string; existingHandle?: { sandboxQueue?: string } } };
      assert.equal(childOut.receivedWorkspace?.workspaceId, result.workspaceId);
      assert.ok(childOut.receivedWorkspace?.leaseId);
      assert.equal(childOut.receivedWorkspace?.existingHandle?.sandboxQueue, 'agent-sandbox-0');

      // Verify strict deliver-before-revoke ordering!
      const deliverIdx = ctx.eventLog.findIndex(e => e.startsWith('deliverHttp:'));
      const revokeIdx = ctx.eventLog.findIndex(e => e.startsWith('revokeAuth:'));
      assert.ok(deliverIdx >= 0 && revokeIdx > deliverIdx, `expected deliver before revoke: ${JSON.stringify(ctx.eventLog)}`);
      assert.equal(ctx.revokedOfflineTokens.length, 1);

      // Verify Temporal Event History & sandbox payloads NEVER contain plaintext offline or rotated tokens!
      const history = await handle.fetchHistory();
      const historyText = JSON.stringify(history);
      assert.equal(historyText.includes(SECRET_OFFLINE_TOKEN), false, 'plaintext offline token leaked into Event History!');
      assert.equal(historyText.includes('SECRET_ROTATED_RT_'), false, 'rotated offline token leaked into Event History!');
      const sandboxText = JSON.stringify(ctx.sandboxPayloads);
      assert.equal(sandboxText.includes(SECRET_OFFLINE_TOKEN), false, 'plaintext offline token leaked into sandbox!');
      assert.equal(sandboxText.includes('SECRET_ROTATED_RT_'), false, 'rotated offline token leaked into sandbox!');

      // Verify workspace snapshot committed and lease released.
      const ws = await ctx.workspaces.inspect(result.workspaceId!, 'user:default/alice');
      assert.equal(ws.lease, null);
      assert.ok(ws.latestSnapshot);
    },
  );
});

test('delegationWorkflow: circuit breaker trips at 3 consecutive failures and resets on success; contract validation rejects bad input', async () => {
  await withWorker({}, async ctx => {
    // 1. 3 consecutive failures -> circuit breaker trips before step 4!
    const wfBreaker = await ctx.env.client.workflow.execute('delegationWorkflow', {
      taskQueue: ctx.taskQueue,
      workflowId: 'wf-circuit-breaker-1',
      args: [
        {
          owner: 'user:default/alice',
          workspaceKey: 'alice',
          brief: { instructions: 'test breaker' },
          quota: { exempt: true },
          steps: [1, 2, 3, 4].map(n => ({
            id: `f${n}`,
            title: `Fail ${n}`,
            kind: 'workflow' as const,
            entityRef: 'temporalworkflow:default/echo',
            target: {
              entityRef: 'temporalworkflow:default/echo',
              workflowType: 'echoChildWorkflow',
              taskQueue: ctx.taskQueue,
              contract: ECHO_CONTRACT,
            },
            input: { label: `f${n}`, shouldFail: true },
          })),
        } satisfies DelegationWorkflowInput,
      ],
    });
    assert.equal(wfBreaker.status, 'failed');
    assert.equal(wfBreaker.reason, 'circuit_breaker');
    assert.equal(wfBreaker.circuitBreakerTripped, true);
    assert.ok(typeof wfBreaker.circuitBreakerTrippedAt === 'number');
    assert.equal(wfBreaker.steps.length, 3, 'step 4 must not execute after circuit breaker trips');

    // 2. Non-consecutive failures (fail, succeed, fail, fail) reset counter and do NOT trip!
    const wfReset = await ctx.env.client.workflow.execute('delegationWorkflow', {
      taskQueue: ctx.taskQueue,
      workflowId: 'wf-circuit-reset-1',
      args: [
        {
          owner: 'user:default/alice',
          workspaceKey: 'alice',
          brief: { instructions: 'test reset' },
          quota: { exempt: true },
          steps: [
            { id: 'r1', title: 'fail 1', kind: 'workflow', entityRef: 'temporalworkflow:default/echo', target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue }, input: { label: 'r1', shouldFail: true } },
            { id: 'r2', title: 'pass 2', kind: 'workflow', entityRef: 'temporalworkflow:default/echo', target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue }, input: { label: 'r2' } },
            { id: 'r3', title: 'fail 3', kind: 'workflow', entityRef: 'temporalworkflow:default/echo', target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue }, input: { label: 'r3', shouldFail: true } },
            { id: 'r4', title: 'pass 4', kind: 'workflow', entityRef: 'temporalworkflow:default/echo', target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue }, input: { label: 'r4' } },
          ],
        } satisfies DelegationWorkflowInput,
      ],
    });
    assert.equal(wfReset.status, 'completed');
    assert.equal(wfReset.circuitBreakerTripped, false);
    assert.equal(wfReset.steps.length, 4);

    // 3. Contract schema mismatch fails step cleanly with ContractValidationError!
    const wfBadContract = await ctx.env.client.workflow.execute('delegationWorkflow', {
      taskQueue: ctx.taskQueue,
      workflowId: 'wf-bad-contract-1',
      args: [
        {
          owner: 'user:default/alice',
          workspaceKey: 'alice',
          brief: { instructions: 'test bad contract' },
          quota: { exempt: true },
          steps: [
            {
              id: 'c1',
              title: 'bad input',
              kind: 'workflow',
              entityRef: 'temporalworkflow:default/echo',
              target: {
                entityRef: 'temporalworkflow:default/echo',
                workflowType: 'echoChildWorkflow',
                taskQueue: ctx.taskQueue,
                contract: ECHO_CONTRACT,
              },
              input: { label: '' }, // violates minLength: 1
            },
          ],
        } satisfies DelegationWorkflowInput,
      ],
    });
    assert.equal(wfBadContract.status, 'failed');
    assert.match(wfBadContract.steps[0].error ?? '', /contract input validation failed/);
  });
});

test('delegationWorkflow: enforces 10-step cap, 100k token budget, 40 tool call budget, and workspace_lost', async () => {
  await withWorker({}, async ctx => {
    // 1. >10 steps rejected immediately.
    await assert.rejects(
      ctx.env.client.workflow.execute('delegationWorkflow', {
        taskQueue: ctx.taskQueue,
        workflowId: 'wf-too-many-steps-1',
        args: [
          {
            owner: 'user:default/alice',
            workspaceKey: 'alice',
            brief: { instructions: 'too many steps' },
            quota: { exempt: true },
            steps: Array.from({ length: 11 }, (_, i) => ({
              id: `s${i + 1}`,
              title: `step ${i + 1}`,
              kind: 'agent' as const,
              instructions: 'run',
            })),
          } satisfies DelegationWorkflowInput,
        ],
      }),
      err => {
        const causeMsg = (err as { cause?: { message?: string } })?.cause?.message ?? String(err);
        return /exceeding maxSteps/.test(causeMsg);
      },
    );

    // 2. Token budget (100,000) stops chain before step 2.
    const wfTokens = await ctx.env.client.workflow.execute('delegationWorkflow', {
      taskQueue: ctx.taskQueue,
      workflowId: 'wf-token-budget-1',
      args: [
        {
          owner: 'user:default/alice',
          workspaceKey: 'alice',
          brief: { instructions: 'token budget' },
          quota: { exempt: true },
          steps: [
            { id: 't1', title: 'heavy', kind: 'workflow', entityRef: 'temporalworkflow:default/echo', target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue }, input: { label: 't1', usedTokens: 100_000 } },
            { id: 't2', title: 'never', kind: 'workflow', entityRef: 'temporalworkflow:default/echo', target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue }, input: { label: 't2' } },
          ],
        } satisfies DelegationWorkflowInput,
      ],
    });
    assert.equal(wfTokens.status, 'failed');
    assert.equal(wfTokens.reason, 'token_budget_exceeded');
    assert.equal(wfTokens.steps.length, 1);

    // 3. Tool call budget (40) stops chain before step 2.
    const wfCalls = await ctx.env.client.workflow.execute('delegationWorkflow', {
      taskQueue: ctx.taskQueue,
      workflowId: 'wf-tool-budget-1',
      args: [
        {
          owner: 'user:default/alice',
          workspaceKey: 'alice',
          brief: { instructions: 'tool budget' },
          quota: { exempt: true },
          steps: [
            { id: 'm1', title: 'many tools', kind: 'workflow', entityRef: 'temporalworkflow:default/echo', target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue }, input: { label: 'm1', toolCalls: 40 } },
            { id: 'm2', title: 'never', kind: 'workflow', entityRef: 'temporalworkflow:default/echo', target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue }, input: { label: 'm2' } },
          ],
        } satisfies DelegationWorkflowInput,
      ],
    });
    assert.equal(wfCalls.status, 'failed');
    assert.equal(wfCalls.reason, 'tool_call_budget_exceeded');
    assert.equal(wfCalls.steps.length, 1);

    // 4. workspace_lost immediately fails chain without retrying and names the step.
    const wfLost = await ctx.env.client.workflow.execute('delegationWorkflow', {
      taskQueue: ctx.taskQueue,
      workflowId: 'wf-workspace-lost-1',
      args: [
        {
          owner: 'user:default/alice',
          workspaceKey: 'alice',
          brief: { instructions: 'lost worktree' },
          quota: { exempt: true },
          steps: [
            { id: 'w1', title: 'step 1', kind: 'agent', instructions: 'init workspace' },
            { id: 'w2', title: 'step 2 loses worktree', kind: 'workflow', entityRef: 'temporalworkflow:default/echo', target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue }, input: { label: 'w2', loseWorkspace: true } },
            { id: 'w3', title: 'never', kind: 'agent', instructions: 'skip' },
          ],
        } satisfies DelegationWorkflowInput,
      ],
    });
    assert.equal(wfLost.status, 'failed');
    assert.equal(wfLost.reason, 'workspace_lost');
    assert.equal(wfLost.lostWorktreeStepId, 'w2');
    assert.equal(wfLost.steps.length, 2);
    assert.equal(ctx.snapshotsTaken, 0, 'workspace_lost must not overwrite previous committed snapshot');
  });
});

test('Temporal time-skipping: 2h execution timer pauses during 10h approval wait, and fires when active execution exceeds 2h', async () => {
  await withWorker({}, async ctx => {
    // Part A: 70m active + 10h approval wait + 40m active = 110m (< 2h) -> MUST COMPLETE!
    const wfPaused = await ctx.env.client.workflow.start('delegationWorkflow', {
      taskQueue: ctx.taskQueue,
      workflowId: 'wf-2h-pause-ok',
      args: [
        {
          owner: 'user:default/alice',
          workspaceKey: 'alice',
          brief: { instructions: 'pause timer during approval' },
          quota: { exempt: true },
          steps: [
            {
              id: 'p1',
              title: '70m step',
              kind: 'workflow',
              entityRef: 'temporalworkflow:default/echo',
              target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue },
              input: { label: 'p1', sleepMs: 70 * 60_000 },
            },
            {
              id: 'p2',
              title: 'approved 40m step',
              kind: 'workflow',
              requiresApproval: true,
              entityRef: 'temporalworkflow:default/echo',
              target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue },
              input: { label: 'p2', sleepMs: 40 * 60_000 },
            },
          ],
        } satisfies DelegationWorkflowInput,
      ],
    });

    // Advance 75m so p1 finishes and p2 enters approval wait.
    await ctx.env.sleep('75 minutes');
    const waitingSnap = await wfPaused.query(delegationStatus);
    assert.equal(waitingSnap.waitingForApproval?.stepId, 'p2');

    // Wait 10 HOURS in approval wait — 2h execution timer MUST stay paused!
    await ctx.env.sleep('10 hours');
    const stillWaiting = await wfPaused.query(delegationStatus);
    assert.equal(stillWaiting.status, 'waiting_approval');

    await wfPaused.executeUpdate(approveStep, { args: [{ stepId: 'p2', decision: 'approve' }] });
    const pausedResult = (await wfPaused.result()) as DelegationFinalResult;
    assert.equal(pausedResult.status, 'completed');
    assert.equal(pausedResult.steps.length, 2);

    // Part B: 70m active + 60m active = 130m (> 2h) -> MUST TIME OUT with execution_timeout!
    const exceededResult = (await ctx.env.client.workflow.execute('delegationWorkflow', {
      taskQueue: ctx.taskQueue,
      workflowId: 'wf-2h-exceeded',
      args: [
        {
          owner: 'user:default/alice',
          workspaceKey: 'alice',
          brief: { instructions: 'exceed 2h active time' },
          quota: { exempt: true },
          steps: [
            {
              id: 'e1',
              title: '70m step',
              kind: 'workflow',
              entityRef: 'temporalworkflow:default/echo',
              target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue },
              input: { label: 'e1', sleepMs: 70 * 60_000 },
            },
            {
              id: 'e2',
              title: '60m step',
              kind: 'workflow',
              entityRef: 'temporalworkflow:default/echo',
              target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue },
              input: { label: 'e2', sleepMs: 60 * 60_000 },
            },
          ],
        } satisfies DelegationWorkflowInput,
      ],
    })) as DelegationFinalResult;
    assert.equal(exceededResult.status, 'timed_out');
    assert.equal(exceededResult.reason, 'execution_timeout');
  });
});

test('Temporal time-skipping: 24h approval timeout stops entire chain', async () => {
  await withWorker({}, async ctx => {
    const result = (await ctx.env.client.workflow.execute('delegationWorkflow', {
      taskQueue: ctx.taskQueue,
      workflowId: 'wf-24h-approval-timeout',
      args: [
        {
          owner: 'user:default/alice',
          workspaceKey: 'alice',
          brief: { instructions: 'unapproved wait' },
          quota: { exempt: true },
          steps: [
            {
              id: 'a1',
              title: 'Needs approval',
              kind: 'agent',
              instructions: 'modify prod',
              requiresApproval: true,
            },
            {
              id: 'a2',
              title: 'After approval',
              kind: 'agent',
              instructions: 'never reached',
            },
          ],
        } satisfies DelegationWorkflowInput,
      ],
    })) as DelegationFinalResult;

    assert.equal(result.status, 'timed_out');
    assert.equal(result.reason, 'approval_timeout');
    assert.equal(result.steps.length, 0);
  });
});

test('Temporal time-skipping: per-user FIFO quota (max 2 concurrent, cancel while queued, exempt report, and 8h plan expiry while queued)', async () => {
  const owner = 'user:default/quota-fifo-user';
  const qId = quotaWorkflowIdFor(owner);

  await withWorker({}, async ctx => {
    const startChain = (workflowId: string, opts: { requiresApproval?: boolean; exempt?: boolean; planTtlMs?: number } = {}) =>
      ctx.env.client.workflow.start('delegationWorkflow', {
        taskQueue: ctx.taskQueue,
        workflowId,
        args: [
          {
            delegationId: workflowId,
            owner,
            workspaceKey: 'alice',
            brief: { instructions: `chain ${workflowId}` },
            ...(opts.exempt ? { quota: { exempt: true } } : {}),
            ...(opts.planTtlMs !== undefined ? { planExpiresAt: Date.now() + opts.planTtlMs } : {}),
            steps: [
              {
                id: 's1',
                title: `step ${workflowId}`,
                kind: 'workflow',
                requiresApproval: opts.requiresApproval,
                entityRef: 'temporalworkflow:default/echo',
                target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue },
                input: { label: workflowId },
              },
            ],
          } satisfies DelegationWorkflowInput,
        ],
      });

    // Start c1 and c2 (occupying both concurrent slots for this user, paused on approval).
    const c1 = await startChain('wf-q-1', { requiresApproval: true });
    const c2 = await startChain('wf-q-2', { requiresApproval: true });
    while ((await c1.query(delegationStatus)).waitingForApproval?.stepId !== 's1') await new Promise(r => setTimeout(r, 20));
    while ((await c2.query(delegationStatus)).waitingForApproval?.stepId !== 's1') await new Promise(r => setTimeout(r, 20));

    // Start c3 and c4 -> must queue in FIFO order!
    const c3 = await startChain('wf-q-3', { requiresApproval: true });
    while (!(await ctx.env.client.workflow.getHandle(qId).query(quotaState)).queue.includes('wf-q-3')) {
      await new Promise(r => setTimeout(r, 20));
    }
    const c4 = await startChain('wf-q-4', { requiresApproval: true });
    while (!(await ctx.env.client.workflow.getHandle(qId).query(quotaState)).queue.includes('wf-q-4')) {
      await new Promise(r => setTimeout(r, 20));
    }
    const c5Expiring = await startChain('wf-q-5-expiring');
    while (!(await ctx.env.client.workflow.getHandle(qId).query(quotaState)).queue.includes('wf-q-5-expiring')) {
      await new Promise(r => setTimeout(r, 20));
    }

    const qBefore = await ctx.env.client.workflow.getHandle(qId).query(quotaState);
    assert.deepEqual(qBefore.active.sort(), ['wf-q-1', 'wf-q-2']);
    assert.deepEqual(qBefore.queue, ['wf-q-3', 'wf-q-4', 'wf-q-5-expiring']);

    // Proactive report chain (`quota.exempt: true`) bypasses quota immediately!
    const reportOut = (await (await startChain('wf-q-exempt-report', { exempt: true })).result()) as DelegationFinalResult;
    assert.equal(reportOut.status, 'completed');

    // Stop c4 while queued -> cancels quota request and leaves [c3, c5Expiring]!
    await c4.executeUpdate(stopDelegation, { args: [{ reason: 'cancelled in queue' }] });
    const c4Res = (await c4.result()) as DelegationFinalResult;
    assert.equal(c4Res.status, 'stopped');

    // Approve c1 -> completes and releases slot -> c3 (FIFO head!) is promoted next!
    await c1.executeUpdate(approveStep, { args: [{ stepId: 's1', decision: 'approve' }] });
    assert.equal(((await c1.result()) as DelegationFinalResult).status, 'completed');
    while ((await c3.query(delegationStatus)).waitingForApproval?.stepId !== 's1') await new Promise(r => setTimeout(r, 20));

    const qMid = await ctx.env.client.workflow.getHandle(qId).query(quotaState);
    assert.deepEqual(qMid.active.sort(), ['wf-q-2', 'wf-q-3']);
    assert.deepEqual(qMid.queue, ['wf-q-5-expiring']);

    // Advance Temporal time by 8 hours while c2 & c3 are paused in approval wait:
    // c5Expiring MUST expire via its 8h plan TTL while queued (queue time counts toward plan expiry)!
    await ctx.env.sleep('485 minutes');
    const c5Res = (await c5Expiring.result()) as DelegationFinalResult;
    assert.equal(c5Res.status, 'expired');
    assert.equal(c5Res.reason, 'plan_expired');

    // Finish c2 and c3 cleanly so worker shuts down promptly.
    await c2.executeUpdate(approveStep, { args: [{ stepId: 's1', decision: 'approve' }] });
    await c3.executeUpdate(approveStep, { args: [{ stepId: 's1', decision: 'approve' }] });
    assert.equal(((await c2.result()) as DelegationFinalResult).status, 'completed');
    assert.equal(((await c3.result()) as DelegationFinalResult).status, 'completed');

    const qAfter = await ctx.env.client.workflow.getHandle(qId).query(quotaState);
    assert.deepEqual(qAfter.active, []);
    assert.deepEqual(qAfter.queue, []);
  });
});
