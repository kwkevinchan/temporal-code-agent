import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { isCancellation } from '@temporalio/workflow';
import { bundleWorkflowCode, Worker, type WorkflowBundleWithSourceMap } from '@temporalio/worker';
import { ORCHESTRATOR_QUEUE, type AgentResult, type PrepareInput, type RunAgentInput, type SnapshotWorkspaceInput, type SnapshotWorkspaceResult, type VerifyInput, type VerifyResult } from '../../domain/shared/constants';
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
} from './delegationTypesEntry';
import { orchestratorActivities } from '../temporal-activities';
import {
  createDelegationAddStepHandler,
  createTemporalQuotaClient,
  parseDelegationConfig,
} from '../temporal-activities/delegation';
import { withReplayProtection, type GrantVerifier } from '../grant/grantEnv';
import { McpGateway } from '../mcp/gateway';
import { encryptTicket } from '../token-exchange/ticket';
import { TokenExchangeService, type TokenExchangeAdapter } from '../token-exchange/tokenExchangeService';
import { LlmProxy } from '../http/orchestratorHttpServer';
import { createMemoryOrchestratorStores } from '../store-memory/memoryStores';
import { WorkspaceService } from '../env-config/workspaceEntry';
import type { SandboxHandle } from '../../usecases/ports/sandboxProvider';

const EXCHANGE_KEY = Buffer.alloc(32, 0x55);
const CODE_AGENT_CONTRACT = require('../../../../../contracts/code-agent.contract.json') as WorkflowContract;

function fakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function makeOfflineTicket(
  workflowId: string,
  owner: string,
  refreshToken: string,
  expSeconds = Math.floor(Date.now() / 1000) + 24 * 3600,
): string {
  return encryptTicket(
    EXCHANGE_KEY,
    {
      alg: 'dir',
      enc: 'A256GCM',
      workflowId,
      requestedBy: owner,
      exp: expSeconds,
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
    workflowsPath: require.resolve('../../../test/delegationWorkflows.js'),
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
    onRevokeRunKey?: (env: TestWorkflowEnvironment) => Promise<void>;
    revokeTokensPerCall?: number;
    revokeTokensSequence?: number[];
    toolCallsPerRun?: () => number;
    snapshotThrows?: boolean;
    envConfig?: Record<string, string>;
    useRealProxy?: boolean;
    grantVerifier?: (stores: ReturnType<typeof createMemoryOrchestratorStores>) => GrantVerifier;
    syncTimeWithTemporal?: boolean;
    /** Replaces or adds worker activities. */
    activities?: (base: Record<string, any>) => Record<string, (...args: any[]) => Promise<unknown>>;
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
    proxyBaseUrl?: string;
    mcpUrl?: string;
    syncClock: () => Promise<number>;
  }) => Promise<T>,
): Promise<T> {
  const env = await TestWorkflowEnvironment.createTimeSkipping();
  const taskQueue = ORCHESTRATOR_QUEUE;
  let syncedNow = await env.currentTimeMs();
  const syncClock = async () => {
    syncedNow = await env.currentTimeMs();
    return syncedNow;
  };
  const nowFn = options.syncTimeWithTemporal ? () => syncedNow : Date.now;
  const stores = createMemoryOrchestratorStores({ now: nowFn });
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
        accessToken: fakeJwt({ sub: 'user:default/alice', exp: Math.floor(nowFn() / 1000) + 3600 }),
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
        expiresAt: Math.floor(nowFn() / 1000) + 3600,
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
    now: nowFn,
  });

  const quotaClient = createTemporalQuotaClient(env.client);
  let proxy: LlmProxy | undefined;
  let proxyBaseUrl: string | undefined;
  let mcpUrl: string | undefined;
  let mcpRuntime:
    | {
        config: {
          upstreams: [];
          access: { default: 'all'; unverified: [] };
          limits: { maxCallsPerRun: number; maxRunBytes: number; maxResponseBytes: number; timeoutMs: number };
        };
        publicUrl: string;
      }
    | undefined;

  if (options.useRealProxy) {
    const delegationAddStep = createDelegationAddStepHandler({
      runStore: stores.runs,
      quotaClient,
    });
    const mcpConfig = {
      upstreams: [] as [],
      access: { default: 'all' as const, unverified: [] as [] },
      limits: { maxCallsPerRun: 40, maxRunBytes: 1_000_000, maxResponseBytes: 100_000, timeoutMs: 5000 },
    };
    const gateway = new McpGateway({
      config: mcpConfig,
      runs: {
        async get(id) {
          const rec = await stores.runs.find(id, { includeExpired: true });
          if (!rec) return undefined;
          return { initiator: rec.initiator, verified: rec.verified, trigger: rec.trigger, upstreams: rec.upstreams };
        },
      },
      calls: stores.mcpCalls,
      runStore: stores.runs,
      exchange,
      now: nowFn,
      delegationAddStep,
    });
    proxy = new LlmProxy({
      upstreamBaseUrl: 'http://127.0.0.1:1/v1',
      upstreamKey: 'test-key',
      model: 'test-model',
      now: nowFn,
      runKeyStore: stores.runKeys,
      mcp: gateway,
      delegationAddStep,
    });
    const port = await proxy.listen(0, '127.0.0.1');
    proxyBaseUrl = `http://127.0.0.1:${port}`;
    mcpUrl = `${proxyBaseUrl}/mcp`;
    mcpRuntime = { config: mcpConfig, publicUrl: mcpUrl };
  }

  const grantVerifier: GrantVerifier = options.grantVerifier
    ? options.grantVerifier(stores)
    : {
        async verify(args) {
          return {
            verified: true,
            jti: `jti-${args.runId}`,
            requestedBy: args.requestedBy ?? 'user:default/alice',
            approvedBy: args.approvedBy ?? 'user:default/alice',
            expiresAt: '2099-01-01T00:00:00Z',
          };
        },
      };

  const baseActivities = orchestratorActivities(
    proxy,
    proxyBaseUrl ? `${proxyBaseUrl}/v1` : 'http://orchestrator:8080/v1',
    grantVerifier,
    stores.patches,
    undefined,
    {},
    mcpRuntime,
    stores.runs,
    exchange,
    undefined,
    workspaces,
    {
      runStore: stores.runs,
      exchange,
      mcpCalls: stores.mcpCalls,
      quotaClient,
      jtiStore: stores.jtis,
      now: nowFn,
      env: { ...process.env, ...options.envConfig },
      config: parseDelegationConfig({
        DELEGATION_BACKSTAGE_BASE_URL: 'http://backstage.test:7007',
        ...(options.envConfig ?? {}),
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
  let revokeIdx = 0;
  const activities = {
    ...baseActivities,
    ...(options.syncTimeWithTemporal
      ? {
          async acceptDelegationAuth(args: Parameters<typeof baseActivities.acceptDelegationAuth>[0]) {
            await syncClock();
            return baseActivities.acceptDelegationAuth(args);
          },
          async extendDelegationRunExpiry(args: Parameters<typeof baseActivities.extendDelegationRunExpiry>[0]) {
            await syncClock();
            return baseActivities.extendDelegationRunExpiry(args);
          },
          async createWorkspace(args: Parameters<typeof baseActivities.createWorkspace>[0]) {
            await syncClock();
            return baseActivities.createWorkspace(args);
          },
          async heartbeatWorkspaceLease(args: Parameters<typeof baseActivities.heartbeatWorkspaceLease>[0]) {
            await syncClock();
            return baseActivities.heartbeatWorkspaceLease(args);
          },
          async releaseWorkspaceLease(args: Parameters<typeof baseActivities.releaseWorkspaceLease>[0]) {
            await syncClock();
            return baseActivities.releaseWorkspaceLease(args);
          },
          ...(options.useRealProxy
            ? {
                async issueRunKey(args: Parameters<typeof baseActivities.issueRunKey>[0]) {
                  await syncClock();
                  return baseActivities.issueRunKey(args);
                },
                async revokeRunKey(args: Parameters<typeof baseActivities.revokeRunKey>[0]) {
                  await syncClock();
                  return baseActivities.revokeRunKey(args);
                },
              }
            : {}),
        }
      : {}),
    ...(options.useRealProxy
      ? {}
      : {
          async issueRunKey(_args: Parameters<typeof baseActivities.issueRunKey>[0]) {
            issuedSeq += 1;
            return { key: `rk-test-${issuedSeq}`, baseUrl: 'http://orchestrator:8080/v1' };
          },
          async revokeRunKey() {
            await options.onRevokeRunKey?.(env);
            const delta =
              options.revokeTokensSequence && revokeIdx < options.revokeTokensSequence.length
                ? options.revokeTokensSequence[revokeIdx++]
                : (options.revokeTokensPerCall ?? 100);
            accumulatedTokens += delta;
            return { usedTokens: accumulatedTokens };
          },
          async runToolCallCount() {
            return { calls: options.toolCallsPerRun ? options.toolCallsPerRun() : 1, bytes: 0 };
          },
        }),
    async deliverDelegationResult(args: Parameters<typeof baseActivities.deliverDelegationResult>[0]) {
      if (options.syncTimeWithTemporal) await syncClock();
      eventLog.push(`deliverStart:${args.result.delegationId}`);
      if (options.onDeliver) {
        await options.onDeliver({ runId: args.runId, owner: args.owner, result: args.result, env });
      }
      return baseActivities.deliverDelegationResult(args);
    },
    async revokeDelegationAuth(args: { runId: string }) {
      if (options.syncTimeWithTemporal) await syncClock();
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
        createdAt: nowFn(),
      };
    },
    async testSandboxKill(_handle: SandboxHandle): Promise<void> {},
  };

  const worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue,
    workflowBundle,
    activities: { ...activities, ...options.activities?.(activities) },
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
        ...(proxyBaseUrl ? { proxyBaseUrl } : {}),
        ...(mcpUrl ? { mcpUrl } : {}),
        syncClock,
      }),
    );
  } finally {
    if (proxy) await proxy.close();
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

test('delegationWorkflow: agent steps stop the chain at 500k tokens and at 40 tool calls', async () => {
  const run = (workflowId: string, options: Parameters<typeof withWorker>[0]) =>
    withWorker(options, async ({ env, taskQueue }) => {
      const input: DelegationWorkflowInput = {
        owner: 'user:default/alice',
        workspaceKey: 'alice',
        brief: { instructions: 'budget' },
        quota: { exempt: true },
        steps: [
          { id: 's1', title: 'heavy', kind: 'agent', instructions: 'work' },
          { id: 's2', title: 'never', kind: 'agent', instructions: 'work' },
        ],
      };
      const result: DelegationFinalResult = await env.client.workflow.execute('delegationWorkflow', {
        taskQueue,
        workflowId,
        args: [input],
      });
      return result;
    });
  const [tokens, calls] = await Promise.all([
    run('wf-token-budget-1', { revokeTokensPerCall: 500_000 }),
    run('wf-tool-budget-1', { toolCallsPerRun: () => 40 }),
  ]);
  assert.equal(tokens.status, 'failed');
  assert.equal(tokens.reason, 'token_budget_exceeded');
  assert.equal(tokens.steps.length, 1);
  assert.equal(calls.status, 'failed');
  assert.equal(calls.reason, 'tool_call_budget_exceeded');
  assert.equal(calls.steps.length, 1);
});

/** A step that runs `echoChildWorkflow`. */
function echoStep(id: string, input: Record<string, unknown> = {}): DelegationWorkflowInput['steps'][number] {
  const entityRef = 'temporalworkflow:default/echo';
  const target = { entityRef, workflowType: 'echoChildWorkflow', taskQueue: ORCHESTRATOR_QUEUE };
  return { id, title: id, kind: 'workflow', entityRef, target, input: { label: id, ...input } };
}

test('delegationWorkflow: a child workflow does not count toward the limits of the chain', async () => {
  await withWorker({}, async ({ env, taskQueue }) => {
    const input: DelegationWorkflowInput = {
      owner: 'user:default/alice',
      workspaceKey: 'alice',
      brief: { instructions: 'child over the limits' },
      quota: { exempt: true },
      steps: [
        echoStep('c1', { usedTokens: 150_000, toolCalls: 60 }),
        { id: 'a1', title: 'agent', kind: 'agent', instructions: 'work' },
        echoStep('c2'),
      ],
    };
    const result: DelegationFinalResult = await env.client.workflow.execute('delegationWorkflow', {
      taskQueue,
      workflowId: 'wf-child-over-limits',
      args: [input],
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.steps.length, 3);
    assert.equal(result.usedTokens, 150_100);
    assert.equal(result.toolCalls, 61);
  });
});

test('delegationWorkflow: a child that ended without doing its work fails its step', async () => {
  await withWorker({}, async ({ env, taskQueue }) => {
    const run = async (reason: string): Promise<DelegationFinalResult> =>
      env.client.workflow.execute('delegationWorkflow', {
        taskQueue,
        workflowId: `wf-child-${reason}`,
        args: [
          {
            owner: 'user:default/alice',
            workspaceKey: 'alice',
            brief: { instructions: 'child reason' },
            quota: { exempt: true },
            steps: [echoStep('c1', { reason, usedTokens: 7 })],
          } satisfies DelegationWorkflowInput,
        ],
      });
    for (const reason of ['human_answer_timeout', 'stopped', 'revision_limit']) {
      const result = await run(reason);
      assert.equal(result.status, 'failed', reason);
      assert.equal(result.reason, 'step_failed');
      assert.equal(result.steps[0].status, 'failed');
      assert.equal(result.steps[0].error, `child workflow ended with ${reason}: echo:c1`);
      assert.equal(result.usedTokens, 7);
    }
    assert.equal((await run('no_changes')).status, 'completed');
  });
});

test('Temporal time-skipping: a 10h child leaves the workspace, the offline token and the 2h of the agent steps usable', async () => {
  const owner = 'user:default/alice';
  const workflowId = 'wf-10h-child';
  const maxSeconds: number[] = [];
  await withWorker(
    {
      syncTimeWithTemporal: true,
      onExec: (_handle, input) => {
        maxSeconds.push(input.maxSeconds);
        return { summary: 'agent ok', artifacts: [], sessionId: 'ses_chain_1' };
      },
    },
    async ({ env, eventLog, revokedOfflineTokens, stores, syncClock, taskQueue }) => {
      const startSeconds = Math.floor((await syncClock()) / 1000);
      const input: DelegationWorkflowInput = {
        delegationId: workflowId,
        owner,
        workspaceKey: 'alice',
        brief: { instructions: 'long child' },
        delegation: {
          requestedBy: owner,
          ticket: makeOfflineTicket(workflowId, owner, 'SECRET_10H_RT', startSeconds + 72 * 3600),
        },
        resultDelivery: { conversationId: 'conv-10h' },
        quota: { exempt: true },
        steps: [
          echoStep('c1', { sleepMs: 10 * 3600_000 }),
          { id: 'a1', title: 'agent', kind: 'agent', instructions: 'work' },
        ],
      };
      const handle = await env.client.workflow.start('delegationWorkflow', { taskQueue, workflowId, args: [input] });
      await env.sleep('9 hours');
      await syncClock();
      await stores.sweepExpired();
      const result = (await handle.result()) as DelegationFinalResult;
      assert.equal(result.status, 'completed');
      assert.ok(result.executionMs >= 10 * 3600_000);
      assert.deepEqual(maxSeconds, [1800]);
      assert.equal(result.resultDelivered, true);
      assert.ok(eventLog.includes(`deliverHttp:${workflowId}`));
      assert.ok(revokedOfflineTokens.length >= 1);

      const { events = [] } = await handle.fetchHistory();
      // The sweep would remove an expired lease, and a lost lease makes these activities fail.
      assert.equal(events?.filter(event => event.activityTaskFailedEventAttributes).length, 0);
      await Worker.runReplayHistory({ workflowBundle }, await handle.fetchHistory(), workflowId);
    },
  );
});

test('Temporal time-skipping: a child on the lease of the chain does not shorten it', async () => {
  const workflowId = 'wf-shared-lease';
  const owner = 'user:default/alice';
  await withWorker({ syncTimeWithTemporal: true }, async ctx => {
    const { env, taskQueue } = ctx;
    const entityRef = 'temporalworkflow:default/code-agent';
    const input: DelegationWorkflowInput = {
      delegationId: workflowId,
      owner,
      workspaceKey: 'alice',
      brief: { instructions: 'shared lease' },
      quota: { exempt: true },
      steps: [
        { id: 'a1', title: 'agent', kind: 'agent', instructions: 'work' },
        {
          id: 'c1',
          title: 'child',
          kind: 'workflow',
          entityRef,
          target: { entityRef, workflowType: 'slowFinishCodeAgentWorkflow', taskQueue, passWorkspaceLease: true },
          input: { role: 'researcher', workspaceKey: 'alice', spec: 'look' },
        },
        { id: 'a2', title: 'agent', kind: 'agent', requiresApproval: true, instructions: 'finish' },
      ],
    };
    const handle = await env.client.workflow.start('delegationWorkflow', { taskQueue, workflowId, args: [input] });
    const waiting = async () => (await handle.query(delegationStatus)).waitingForApproval?.stepId === 'a2';
    while (!(await waiting())) {
      const { status } = await handle.describe();
      assert.equal(status.name, 'RUNNING');
      await env.sleep('30 seconds');
    }
    await handle.executeUpdate(approveStep, { args: [{ stepId: 'a2', decision: 'approve', decidedBy: owner }] });
    const result = (await handle.result()) as DelegationFinalResult;
    assert.equal(result.status, 'completed', JSON.stringify(result.steps));
    assert.deepEqual(result.steps.map(step => step.status), ['completed', 'completed', 'completed']);
    assert.equal(ctx.snapshotsTaken, 1);
    const { events = [] } = await handle.fetchHistory();
    assert.equal(events?.filter(event => event.activityTaskFailedEventAttributes).length, 0);
  });
});

test('Temporal time-skipping: a child that never ends is cancelled after 23h', async () => {
  await withWorker({}, async ({ env, taskQueue }) => {
    const workflowId = 'wf-endless-child';
    const input: DelegationWorkflowInput = {
      owner: 'user:default/alice',
      workspaceKey: 'alice',
      brief: { instructions: 'endless child' },
      quota: { exempt: true },
      steps: [echoStep('c1', { waitForCancel: true }), echoStep('c2')],
    };
    const handle = await env.client.workflow.start('delegationWorkflow', { taskQueue, workflowId, args: [input] });
    await env.sleep('22 hours');
    assert.equal((await handle.query(delegationStatus)).status, 'running');
    const result = (await handle.result()) as DelegationFinalResult;
    assert.equal(result.status, 'timed_out');
    assert.equal(result.reason, 'execution_timeout');
    assert.equal(result.steps.length, 1);
    const child = await env.client.workflow.getHandle(`${workflowId}/step-1-c1`).describe();
    assert.equal(child.status.name, 'CANCELLED');
  });
});

test('delegationWorkflow: enforces 10-step cap and workspace_lost', async () => {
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

    // 2. workspace_lost immediately fails chain without retrying and names the step.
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

test('Temporal time-skipping: 2h execution timer pauses during 10h approval wait, and fires when agent steps exceed 2h', async () => {
  await withWorker({}, async ({ env, taskQueue }) => {
    const input = (firstMinutes: number, secondMinutes: number, requiresApproval: boolean): DelegationWorkflowInput => ({
      owner: 'user:default/alice',
      workspaceKey: 'alice',
      brief: { instructions: 'execution time' },
      quota: { exempt: true },
      steps: [
        { id: 's1', title: 'first', kind: 'agent', instructions: `takes ${firstMinutes} minutes` },
        { id: 's2', title: 'second', kind: 'agent', instructions: `takes ${secondMinutes} minutes`, requiresApproval },
      ],
    });

    // 70m + 10h approval wait + 40m = 110m of execution.
    const paused = await env.client.workflow.start('delegationWorkflow', {
      taskQueue,
      workflowId: 'wf-2h-pause-ok',
      args: [input(70, 40, true)],
    });
    await env.sleep('75 minutes');
    assert.equal((await paused.query(delegationStatus)).waitingForApproval?.stepId, 's2');
    await env.sleep('10 hours');
    assert.equal((await paused.query(delegationStatus)).status, 'waiting_approval');
    await paused.executeUpdate(approveStep, { args: [{ stepId: 's2', decision: 'approve' }] });
    const pausedResult = (await paused.result()) as DelegationFinalResult;
    assert.equal(pausedResult.status, 'completed');
    assert.equal(pausedResult.steps.length, 2);

    // 70m + 60m = 130m of execution.
    const exceeded: DelegationFinalResult = await env.client.workflow.execute('delegationWorkflow', {
      taskQueue,
      workflowId: 'wf-2h-exceeded',
      args: [input(70, 60, false)],
    });
    assert.equal(exceeded.status, 'timed_out');
    assert.equal(exceeded.reason, 'execution_timeout');
    assert.equal(exceeded.steps.length, 2);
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

const CANCELLED_STEPS: { name: string; step: DelegationWorkflowInput['steps'][number] }[] = [
  { name: 'an agent step', step: { id: 's1', title: 'Agent', kind: 'agent', instructions: 'work' } },
  {
    name: 'a workflow step',
    step: {
      id: 's1',
      title: 'Child',
      kind: 'workflow',
      entityRef: 'temporalworkflow:default/echo',
      target: {
        entityRef: 'temporalworkflow:default/echo',
        workflowType: 'echoChildWorkflow',
        taskQueue: ORCHESTRATOR_QUEUE,
      },
      input: { label: 'c1', waitForCancel: true },
    },
  },
];

for (const { name, step } of CANCELLED_STEPS) {
  test(`Temporal: cancelling the workflow during ${name} ends the delegation`, { timeout: 60_000 }, async () => {
    const workflowId = `wf-cancel-${step.kind}`;
    const agent = { started: () => {}, release: () => {} };
    const agentStarted = new Promise<void>(resolve => (agent.started = resolve));
    // The agent keeps running until the workflow has ended, so that it cannot finish while it is cancelled.
    const workflowEnded = new Promise<void>(resolve => (agent.release = resolve));
    await withWorker(
      {
        onExec: async () => {
          agent.started();
          await workflowEnded;
          return { summary: 'too late', artifacts: [] };
        },
      },
      async ({ env, taskQueue, workspaces }) => {
        const { workflow } = env.client;
        const input: DelegationWorkflowInput = {
          owner: 'user:default/alice',
          workspaceKey: 'alice',
          brief: { instructions: 'cancel while a step runs' },
          quota: { exempt: true },
          steps: [step],
        };
        const handle = await workflow.start('delegationWorkflow', { taskQueue, workflowId, args: [input] });
        if (step.kind === 'agent') {
          await agentStarted;
        } else {
          const child = workflow.getHandle(`${workflowId}/step-1-s1`);
          while (!(await child.describe().catch(() => undefined))) await new Promise(done => setTimeout(done, 50));
        }
        await handle.cancel();
        try {
          await assert.rejects(handle.result(), (error: Error) => isCancellation(error.cause));
        } finally {
          agent.release();
        }

        const status = await handle.query(delegationStatus);
        assert.equal(status.finalResult?.status, 'cancelled');
        assert.equal(status.finalResult?.reason, 'workflow_cancelled');
        const history = await handle.fetchHistory();
        assert.equal(history.events?.filter(event => event.workflowTaskFailedEventAttributes).length, 0);
        // The lease was released: the owner can use the workspace again.
        const workspaceId = status.workspaceId!;
        await workspaces.claimLease({ workspaceId, owner: input.owner, holder: 'next' });
        await Worker.runReplayHistory({ workflowBundle }, history, workflowId);
      },
    );
  });
}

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

test('delegationWorkflow -> real codeAgentWorkflow child handoff: contract validation, replay-protected verifyGrant, acceptTicket, verifyWorkspaceLease, and child toolCalls reporting', async () => {
  const repoRoot = join(__dirname, '..', '..', '..', '..', '..');
  const codeAgentContract = JSON.parse(
    readFileSync(join(repoRoot, 'contracts', 'code-agent.contract.json'), 'utf8'),
  ) as WorkflowContract;

  const workflowId = 'wf-parent-real-code-agent';
  const parentTicket = makeOfflineTicket(workflowId, 'user:default/alice', 'SECRET_CHILD_HANDOFF_RT');
  let childExecRunId: string | undefined;

  await withWorker(
    {
      useRealProxy: true,
      grantVerifier: stores =>
        withReplayProtection(
          {
            async verify(args) {
              assert.equal(args.grant, 'parent-grant-token-once');
              return {
                verified: true,
                jti: 'parent-jti-once',
                requestedBy: 'user:default/alice',
                approvedBy: 'user:default/alice',
                expiresAt: '2099-01-01T00:00:00Z',
              };
            },
          },
          { jtiStore: stores.jtis },
        ),
      onExec: async (_handle, input) => {
        // Record 3 real MCP calls under the child codeAgentWorkflow runId to verify toolCalls propagation.
        const record = await activeStores.runKeys.findByKey(input.runKey);
        assert.ok(record, 'child run key must be live in runKeyStore');
        childExecRunId = record.runId;
        for (let i = 0; i < 3; i++) {
          await activeStores.mcpCalls.append({
            runId: record.runId,
            initiator: 'user:default/alice',
            upstream: 'stub',
            tool: 'search',
            params: {},
            resultCount: 1,
            bytes: 16,
            durationMs: 5,
            outcome: 'success',
          });
        }
        return { summary: 'child code-agent finished', artifacts: [], sessionId: 'ses_child_real' };
      },
    },
    async ctx => {
      activeStores = ctx.stores;
      const result = (await ctx.env.client.workflow.execute('delegationWorkflow', {
        taskQueue: ctx.taskQueue,
        workflowId,
        args: [
          {
            delegationId: workflowId,
            owner: 'user:default/alice',
            workspaceKey: 'alice',
            brief: { instructions: 'handoff to real code-agent child' },
            quota: { exempt: true },
            delegation: {
              requestedBy: 'user:default/alice',
              approvedBy: 'user:default/alice',
              grant: 'parent-grant-token-once',
              ticket: parentTicket,
            },
            steps: [
              {
                id: 'code-step',
                title: 'Run code-agent child',
                kind: 'workflow',
                entityRef: 'temporalworkflow:default/code-agent',
                target: {
                  entityRef: 'temporalworkflow:default/code-agent',
                  workflowType: 'codeAgentWorkflow',
                  taskQueue: ctx.taskQueue,
                  operation: 'execute',
                  contract: codeAgentContract,
                  passWorkspaceLease: true,
                },
                input: {
                  role: 'researcher',
                  workspaceKey: 'alice',
                  spec: 'inspect repository layout',
                },
              },
            ],
          } satisfies DelegationWorkflowInput,
        ],
      })) as DelegationFinalResult;

      assert.equal(result.status, 'completed', `expected completed, got ${result.status} (${result.reason}): ${JSON.stringify(result.steps)}`);
      assert.equal(result.steps.length, 1);
      assert.equal(result.steps[0].status, 'completed');
      assert.equal(result.steps[0].toolCalls, 3);
      assert.equal(result.toolCalls, 3);
      assert.ok(childExecRunId && childExecRunId.startsWith(`${workflowId}/step-1-code-step/`));
    },
  );
});

let activeStores!: ReturnType<typeof createMemoryOrchestratorStores>;

test('Temporal time-skipping: userQuotaWorkflow liveness check evicts force-terminated active delegations and unblocks queued waiter', async () => {
  const owner = 'user:default/quota-liveness-user';
  const qId = quotaWorkflowIdFor(owner);

  await withWorker({}, async ctx => {
    const startChain = (workflowId: string, requiresApproval: boolean) =>
      ctx.env.client.workflow.start('delegationWorkflow', {
        taskQueue: ctx.taskQueue,
        workflowId,
        args: [
          {
            delegationId: workflowId,
            owner,
            workspaceKey: 'alice',
            brief: { instructions: `chain ${workflowId}` },
            steps: [
              {
                id: 's1',
                title: `step ${workflowId}`,
                kind: 'workflow',
                requiresApproval,
                entityRef: 'temporalworkflow:default/echo',
                target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue },
                input: { label: workflowId },
              },
            ],
          } satisfies DelegationWorkflowInput,
        ],
      });

    const c1 = await startChain('wf-live-1', true);
    const c2 = await startChain('wf-live-2', true);
    while ((await c1.query(delegationStatus)).waitingForApproval?.stepId !== 's1') await new Promise(r => setTimeout(r, 20));
    while ((await c2.query(delegationStatus)).waitingForApproval?.stepId !== 's1') await new Promise(r => setTimeout(r, 20));

    const c3 = await startChain('wf-live-3', false);
    while (!(await ctx.env.client.workflow.getHandle(qId).query(quotaState)).queue.includes('wf-live-3')) {
      await new Promise(r => setTimeout(r, 20));
    }

    // Force-terminate both active workflows so releaseQuotaSlot is NEVER called!
    await c1.terminate('simulated force termination 1');
    await c2.terminate('simulated force termination 2');

    // Advance past the 5-minute liveness check interval: quota workflow must evict c1 & c2 and promote c3!
    await ctx.env.sleep('6 minutes');
    const c3Res = (await c3.result()) as DelegationFinalResult;
    assert.equal(c3Res.status, 'completed');

    const qAfter = await ctx.env.client.workflow.getHandle(qId).query(quotaState);
    assert.deepEqual(qAfter.active, []);
    assert.deepEqual(qAfter.queue, []);
  });
});

test('Temporal: DELEGATION_MAX_CONCURRENT_PER_USER env var takes effect when quota.maxConcurrent is omitted', async () => {
  const owner = 'user:default/quota-env-3-user';
  const qId = quotaWorkflowIdFor(owner);

  await withWorker({ envConfig: { DELEGATION_MAX_CONCURRENT_PER_USER: '3' } }, async ctx => {
    const startChain = (workflowId: string) =>
      ctx.env.client.workflow.start('delegationWorkflow', {
        taskQueue: ctx.taskQueue,
        workflowId,
        args: [
          {
            delegationId: workflowId,
            owner,
            workspaceKey: 'alice',
            brief: { instructions: `chain ${workflowId}` },
            steps: [
              {
                id: 's1',
                title: `step ${workflowId}`,
                kind: 'workflow',
                requiresApproval: true,
                entityRef: 'temporalworkflow:default/echo',
                target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue },
                input: { label: workflowId },
              },
            ],
          } satisfies DelegationWorkflowInput,
        ],
      });

    const c1 = await startChain('wf-env3-1');
    const c2 = await startChain('wf-env3-2');
    const c3 = await startChain('wf-env3-3');
    while ((await c1.query(delegationStatus)).waitingForApproval?.stepId !== 's1') await new Promise(r => setTimeout(r, 20));
    while ((await c2.query(delegationStatus)).waitingForApproval?.stepId !== 's1') await new Promise(r => setTimeout(r, 20));
    while ((await c3.query(delegationStatus)).waitingForApproval?.stepId !== 's1') await new Promise(r => setTimeout(r, 20));

    const q = await ctx.env.client.workflow.getHandle(qId).query(quotaState);
    assert.equal(q.maxConcurrent, 3);
    assert.equal(q.active.length, 3);
    assert.deepEqual(q.queue, []);

    for (const h of [c1, c2, c3]) {
      await h.executeUpdate(approveStep, { args: [{ stepId: 's1', decision: 'approve' }] });
      assert.equal(((await h.result()) as DelegationFinalResult).status, 'completed');
    }
  });
});

test('Temporal: configured ceilings let a chain go past the built-in limits', async () => {
  const run = (ctx: Parameters<Parameters<typeof withWorker>[1]>[0], workflowId: string, count: number) =>
    ctx.env.client.workflow.execute('delegationWorkflow', {
      taskQueue: ctx.taskQueue,
      workflowId,
      args: [
        {
          owner: 'user:default/alice',
          workspaceKey: 'alice',
          brief: { instructions: 'long chain' },
          quota: { exempt: true },
          limits: { maxTokens: 'unlimited', maxExecutionMs: 'unlimited', maxSteps: 'unlimited' },
          steps: Array.from({ length: count }, (_, i) => ({
            id: `s${i}`,
            title: `Step ${i}`,
            kind: 'agent' as const,
            instructions: 'work',
          })),
        } satisfies DelegationWorkflowInput,
      ],
    }) as Promise<DelegationFinalResult>;

  const envConfig = {
    DELEGATION_MAX_STEPS: '11',
    DELEGATION_MAX_TOKENS: 'unlimited',
    DELEGATION_MAX_EXECUTION_SECONDS: 'unlimited',
  };
  await withWorker({ envConfig, revokeTokensSequence: Array(11).fill(400_000) }, async ctx => {
    const result = await run(ctx, 'wf-ceilings-raised', 11);
    assert.equal(result.status, 'completed');
    assert.equal(result.steps.length, 11);
    assert.equal(result.usedTokens, 4_400_000);
    await assert.rejects(run(ctx, 'wf-ceilings-steps', 12), (error: Error & { cause?: Error }) =>
      /12 steps, exceeding maxSteps \(11\)/.test(String(error.cause?.message)),
    );
  });
});

test('Temporal: interleaved child + agent token accounting reports both, and the agent steps trip the budget', async () => {
  await withWorker({ revokeTokensSequence: [70_000, 35_000] }, async ctx => {
    const result = (await ctx.env.client.workflow.execute('delegationWorkflow', {
      taskQueue: ctx.taskQueue,
      workflowId: 'wf-interleaved-tokens',
      args: [
        {
          owner: 'user:default/alice',
          workspaceKey: 'alice',
          brief: { instructions: 'interleaved token budget' },
          quota: { exempt: true },
          limits: { maxTokens: 100_000 },
          steps: [
            {
              id: 'child-60k',
              title: 'Child uses 60k',
              kind: 'workflow',
              entityRef: 'temporalworkflow:default/echo',
              target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue },
              input: { label: 'c1', usedTokens: 60_000 },
            },
            {
              id: 'agent-70k',
              title: 'Agent uses 70k',
              kind: 'agent',
              instructions: 'step 2',
            },
            {
              id: 'agent-35k',
              title: 'Agent uses 35k (trips 100k)',
              kind: 'agent',
              instructions: 'step 3',
            },
            {
              id: 'never-reached',
              title: 'Never reached',
              kind: 'agent',
              instructions: 'step 4',
            },
          ],
        } satisfies DelegationWorkflowInput,
      ],
    })) as DelegationFinalResult;

    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'token_budget_exceeded');
    assert.equal(result.steps.length, 3);
    assert.equal(result.steps[0].usedTokens, 60_000);
    assert.equal(result.steps[1].usedTokens, 70_000);
    assert.equal(result.steps[2].usedTokens, 35_000);
    assert.equal(result.usedTokens, 165_000);
  });
});

test('Temporal time-skipping: runStore expiry is extended across 7h quota wait + 20h approval wait so delivery and revocation succeed', async () => {
  const owner = 'user:default/alice';
  const qId = quotaWorkflowIdFor(owner);

  await withWorker({ syncTimeWithTemporal: true }, async ctx => {
    const startMs = await ctx.syncClock();

    // Occupy both quota slots with 2 blockers so our target chain sits in the queue for 7h.
    const startBlocker = (id: string) =>
      ctx.env.client.workflow.start('delegationWorkflow', {
        taskQueue: ctx.taskQueue,
        workflowId: id,
        args: [
          {
            delegationId: id,
            owner,
            workspaceKey: 'alice',
            brief: { instructions: id },
            steps: [
              {
                id: 'b1',
                title: 'block',
                kind: 'workflow',
                requiresApproval: true,
                entityRef: 'temporalworkflow:default/echo',
                target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue },
                input: { label: id },
              },
            ],
          } satisfies DelegationWorkflowInput,
        ],
      });

    const b1 = await startBlocker('wf-ttl-b1');
    const b2 = await startBlocker('wf-ttl-b2');
    while ((await b1.query(delegationStatus)).waitingForApproval?.stepId !== 'b1') await new Promise(r => setTimeout(r, 20));
    while ((await b2.query(delegationStatus)).waitingForApproval?.stepId !== 'b1') await new Promise(r => setTimeout(r, 20));

    const wfId = 'wf-ttl-long-wait';
    const ticket = makeOfflineTicket(wfId, owner, 'SECRET_27H_RT', Math.floor(startMs / 1000) + 72 * 3600);
    const target = await ctx.env.client.workflow.start('delegationWorkflow', {
      taskQueue: ctx.taskQueue,
      workflowId: wfId,
      args: [
        {
          delegationId: wfId,
          owner,
          workspaceKey: 'alice',
          brief: { instructions: 'survive 7h queue + 20h approval wait' },
          delegation: { requestedBy: owner, ticket },
          resultDelivery: { conversationId: 'conv-27h' },
          steps: [
            {
              id: 's1',
              title: 'needs approval after queue',
              kind: 'workflow',
              requiresApproval: true,
              entityRef: 'temporalworkflow:default/echo',
              target: { entityRef: 'temporalworkflow:default/echo', workflowType: 'echoChildWorkflow', taskQueue: ctx.taskQueue },
              input: { label: 'survived' },
            },
          ],
        } satisfies DelegationWorkflowInput,
      ],
    });
    while (!(await ctx.env.client.workflow.getHandle(qId).query(quotaState)).queue.includes(wfId)) {
      await new Promise(r => setTimeout(r, 20));
    }

    // Wait 7 hours in quota queue.
    await ctx.env.sleep('7 hours');
    await ctx.syncClock();

    // Release b1 so target gets promoted and enters its 24h approval wait.
    await b1.executeUpdate(approveStep, { args: [{ stepId: 'b1', decision: 'approve' }] });
    assert.equal(((await b1.result()) as DelegationFinalResult).status, 'completed');
    while ((await target.query(delegationStatus)).waitingForApproval?.stepId !== 's1') await new Promise(r => setTimeout(r, 20));

    // Wait 20 hours in approval wait (total 27h > old 26h TTL) and sweep expired runs!
    await ctx.env.sleep('20 hours');
    await ctx.syncClock();
    await ctx.stores.sweepExpired();

    // Approve step -> delivery MUST succeed and offline token MUST be revoked!
    await target.executeUpdate(approveStep, { args: [{ stepId: 's1', decision: 'approve' }] });
    const res = (await target.result()) as DelegationFinalResult;
    assert.equal(res.status, 'completed');
    assert.equal(res.resultDelivered, true);
    assert.ok(ctx.revokedOfflineTokens.length >= 1, 'offline token must be revoked after 27h wait');

    const b2Res = (await b2.result()) as DelegationFinalResult;
    assert.equal(b2Res.status, 'timed_out');
    assert.equal(b2Res.reason, 'approval_timeout');
  });
});

test('Temporal: delegationWorkflow rejects resultDelivery backstageBaseUrl override in input', async () => {
  await withWorker({}, async ctx => {
    await assert.rejects(
      ctx.env.client.workflow.execute('delegationWorkflow', {
        taskQueue: ctx.taskQueue,
        workflowId: 'wf-reject-delivery-override',
        args: [
          {
            owner: 'user:default/alice',
            workspaceKey: 'alice',
            brief: { instructions: 'override attempt' },
            quota: { exempt: true },
            resultDelivery: {
              conversationId: 'conv-1',
              backstageBaseUrl: 'http://evil.example',
            } as unknown as { conversationId: string },
            steps: [{ id: 's1', title: 'step 1', kind: 'agent', instructions: 'work' }],
          } satisfies DelegationWorkflowInput,
        ],
      }),
      (err: unknown) => {
        const msg = `${(err as Error)?.message ?? ''} ${((err as { cause?: Error })?.cause?.message) ?? ''}`;
        return /cannot override orchestrator backstageBaseUrl/.test(msg);
      },
    );
  });
});

test('Temporal: sandbox agent dynamically adds steps via MCP delegation_add_step and POST /delegation/steps while workflow validator enforces rules', async () => {
  let proxyUrlRef = '';
  let mcpUrlRef = '';
  let mcpToolsListed: string[] = [];
  let mcpMissingDodRejected = false;
  let httpDeniedEntityRejected = false;

  await withWorker(
    {
      useRealProxy: true,
      onExec: async (_handle, input) => {
        if (input.spec.includes('## Step 1:')) {
          assert.ok(input.mcpUrl, 'agent step in delegation must receive mcpUrl');
          // 1. Verify delegation_add_step is listed by MCP tools/list.
          const listRes = await fetch(mcpUrlRef, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${input.runKey}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
          });
          const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
          mcpToolsListed = listJson.result.tools.map(t => t.name);

          // 2. Call delegation_add_step via MCP with a valid step -> accepted!
          const mcpOkRes = await fetch(mcpUrlRef, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${input.runKey}` },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: {
                name: 'delegation_add_step',
                arguments: {
                  step: {
                    id: 's2-mcp',
                    title: 'Self-added via MCP',
                    kind: 'agent',
                    entityRef: 'temporalworkflow:default/code-agent',
                    dod: 'MCP step finishes cleanly',
                    instructions: 'run MCP follow-up',
                  },
                },
              },
            }),
          });
          const mcpOkJson = (await mcpOkRes.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
          assert.equal(mcpOkJson.result.isError, false, `MCP addStep failed: ${JSON.stringify(mcpOkJson)}`);

          // 3. Call delegation_add_step via MCP without DoD -> rejected by workflow validator!
          const mcpBadRes = await fetch(mcpUrlRef, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${input.runKey}` },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 3,
              method: 'tools/call',
              params: {
                name: 'delegation_add_step',
                arguments: {
                  step: {
                    id: 's-bad-nodod',
                    title: 'Missing DoD',
                    kind: 'agent',
                    entityRef: 'temporalworkflow:default/code-agent',
                    instructions: 'should fail',
                  },
                },
              },
            }),
          });
          const mcpBadJson = (await mcpBadRes.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
          mcpMissingDodRejected =
            mcpBadJson.result.isError === true && /dod/i.test(mcpBadJson.result.content[0]?.text ?? '');

          // 4. Call POST /delegation/steps on orchestrator proxy with a valid step -> HTTP 200!
          const httpOkRes = await fetch(`${proxyUrlRef}/delegation/steps`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${input.runKey}` },
            body: JSON.stringify({
              step: {
                id: 's3-http',
                title: 'Self-added via HTTP',
                kind: 'agent',
                entityRef: 'temporalworkflow:default/code-agent',
                dod: 'HTTP step finishes cleanly',
                instructions: 'run HTTP follow-up',
              },
            }),
          });
          assert.equal(httpOkRes.status, 200);
          const httpOkBody = (await httpOkRes.json()) as { accepted: boolean; stepId: string; totalSteps: number };
          assert.deepEqual(httpOkBody, { accepted: true, stepId: 's3-http', totalSteps: 3 });

          // 5. Call POST /delegation/steps with denied entity -> HTTP 400 from workflow validator!
          const httpBadRes = await fetch(`${proxyUrlRef}/delegation/steps`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${input.runKey}` },
            body: JSON.stringify({
              step: {
                id: 's-bad-denied',
                title: 'Denied entity',
                kind: 'agent',
                entityRef: 'temporalworkflow:default/prod-deploy',
                dod: 'never allowed',
                instructions: 'forbidden',
              },
            }),
          });
          httpDeniedEntityRejected = httpBadRes.status === 400;
        }
        return { summary: 'ok', artifacts: [], sessionId: 'ses_sandbox_add' };
      },
    },
    async ctx => {
      proxyUrlRef = ctx.proxyBaseUrl!;
      mcpUrlRef = ctx.mcpUrl!;

      const result = (await ctx.env.client.workflow.execute('delegationWorkflow', {
        taskQueue: ctx.taskQueue,
        workflowId: 'wf-sandbox-add-step',
        args: [
          {
            owner: 'user:default/alice',
            workspaceKey: 'alice',
            brief: { instructions: 'agent adds steps dynamically' },
            quota: { exempt: true },
            limits: { denyEntities: ['temporalworkflow:default/prod-deploy'] },
            steps: [
              {
                id: 's1',
                title: 'Initial agent step',
                kind: 'agent',
                instructions: 'plan and add follow-up steps',
              },
            ],
          } satisfies DelegationWorkflowInput,
        ],
      })) as DelegationFinalResult;

      assert.equal(result.status, 'completed');
      assert.deepEqual(
        result.steps.map(s => s.stepId),
        ['s1', 's2-mcp', 's3-http'],
      );
      assert.equal(mcpToolsListed.includes('delegation_add_step'), true);
      assert.equal(mcpMissingDodRejected, true);
      assert.equal(httpDeniedEntityRejected, true);
    },
  );
});

test('Temporal: agent self-added kind:workflow steps resolve target from confirmed plan and block spoofed/nested targets', async () => {
  let proxyUrlRef = '';
  let spoofedRejected = false;
  let nestedRejected = false;
  let unapprovedRejected = false;

  await withWorker(
    {
      useRealProxy: true,
      onExec: async (_handle, input) => {
        if (input.spec.includes('## Step 1:')) {
          const postStep = (step: Record<string, unknown>) =>
            fetch(`${proxyUrlRef}/delegation/steps`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${input.runKey}` },
              body: JSON.stringify({ step }),
            });

          // 1. Spoofed workflowType under an allowed entityRef -> rejected (400)!
          const spoofRes = await postStep({
            id: 's-spoof',
            title: 'Spoof target',
            kind: 'workflow',
            entityRef: 'temporalworkflow:default/echo',
            dod: 'never',
            target: {
              entityRef: 'temporalworkflow:default/echo',
              workflowType: 'prodDeployWorkflow',
              taskQueue: 'prod',
            },
            input: { label: 'spoof' },
          });
          spoofedRejected = spoofRes.status === 400;

          // 2. Nested delegationWorkflow attempt -> rejected (400)!
          const nestedRes = await postStep({
            id: 's-nested',
            title: 'Nested delegation',
            kind: 'workflow',
            entityRef: 'temporalworkflow:default/echo',
            dod: 'never',
            target: {
              entityRef: 'temporalworkflow:default/echo',
              workflowType: 'delegationWorkflow',
              taskQueue: 'code-agent',
            },
            input: { quota: { exempt: true } },
          });
          nestedRejected = nestedRes.status === 400;

          // 3. Unapproved entityRef not in confirmed plan -> rejected (400)!
          const unapprovedRes = await postStep({
            id: 's-unapproved',
            title: 'Unknown entity',
            kind: 'workflow',
            entityRef: 'temporalworkflow:default/unknown-workflow',
            dod: 'never',
            input: { label: 'unknown' },
          });
          unapprovedRejected = unapprovedRes.status === 400;

          // 4. Valid entityRef from confirmed plan (omitting target!) -> orchestrator injects confirmed target -> 200!
          const okRes = await postStep({
            id: 's3-added-echo',
            title: 'Added echo step',
            kind: 'workflow',
            entityRef: 'temporalworkflow:default/echo',
            dod: 'echo completes',
            input: { label: 'from-agent-resolved' },
          });
          assert.equal(okRes.status, 200, `expected 200, got ${okRes.status}: ${await okRes.text()}`);
        }
        return { summary: 'agent ok', artifacts: [], sessionId: 'ses_wf_target' };
      },
    },
    async ctx => {
      proxyUrlRef = ctx.proxyBaseUrl!;
      const handle = await ctx.env.client.workflow.start('delegationWorkflow', {
        taskQueue: ctx.taskQueue,
        workflowId: 'wf-agent-workflow-target-guard',
        args: [
          {
            owner: 'user:default/alice',
            workspaceKey: 'alice',
            brief: { instructions: 'test confirmed plan target resolution' },
            quota: { exempt: true },
            steps: [
              {
                id: 's1-agent',
                title: 'Agent step',
                kind: 'agent',
                instructions: 'try spoofed and valid workflow additions',
              },
              {
                id: 's2-confirmed-echo',
                title: 'Confirmed echo step',
                kind: 'workflow',
                entityRef: 'temporalworkflow:default/echo',
                target: {
                  entityRef: 'temporalworkflow:default/echo',
                  workflowType: 'echoChildWorkflow',
                  taskQueue: ctx.taskQueue,
                  contract: ECHO_CONTRACT,
                },
                input: { label: 'confirmed' },
              },
            ],
          } satisfies DelegationWorkflowInput,
        ],
      });
      // Nobody saw the added workflow step when the plan was confirmed, so it waits for approval.
      while ((await handle.query(delegationStatus)).waitingForApproval?.stepId !== 's3-added-echo') {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await handle.executeUpdate(approveStep, { args: [{ stepId: 's3-added-echo', decision: 'approve' }] });
      const result = (await handle.result()) as DelegationFinalResult;

      assert.equal(result.status, 'completed');
      assert.equal(spoofedRejected, true);
      assert.equal(nestedRejected, true);
      assert.equal(unapprovedRejected, true);
      assert.deepEqual(
        result.steps.map(s => s.stepId),
        ['s1-agent', 's2-confirmed-echo', 's3-added-echo'],
      );
      assert.equal(result.steps[2].summary, 'echo:from-agent-resolved');
    },
  );
});

test('Temporal time-skipping: without ticket (authAccepted=false), runStore expiry is extended across >1h approval wait so token accounting never resets', async () => {
  let stepExecCount = 0;

  await withWorker(
    {
      useRealProxy: true,
      syncTimeWithTemporal: true,
      onExec: async (_handle, input) => {
        stepExecCount += 1;
        // Simulate real token consumption via runKeyStore: Step 1 uses 60k, Step 2 uses 50k (total 110k > 100k cap).
        const record = await activeStores.runKeys.findByKey(input.runKey);
        assert.ok(record, 'runKey must be live in runKeyStore');
        const used = stepExecCount === 1 ? 60_000 : 50_000;
        await activeStores.runKeys.addUsage(record.runId, used);
        return { summary: `step ${stepExecCount} ok`, artifacts: [], sessionId: 'ses_no_ticket' };
      },
    },
    async ctx => {
      activeStores = ctx.stores;
      const handle = await ctx.env.client.workflow.start('delegationWorkflow', {
        taskQueue: ctx.taskQueue,
        workflowId: 'wf-no-ticket-long-approval',
        args: [
          {
            owner: 'user:default/alice',
            workspaceKey: 'alice',
            brief: { instructions: 'no ticket long approval token accounting' },
            quota: { exempt: true },
            limits: { maxTokens: 100_000 },
            steps: [
              {
                id: 's1',
                title: 'First agent step (60k tokens)',
                kind: 'agent',
                instructions: 'step 1',
              },
              {
                id: 's2',
                title: 'Second agent step after 2h approval wait (50k tokens)',
                kind: 'agent',
                requiresApproval: true,
                instructions: 'step 2',
              },
              {
                id: 's3',
                title: 'Must not run once 100k budget is exceeded',
                kind: 'agent',
                instructions: 'step 3',
              },
            ],
          } satisfies DelegationWorkflowInput,
        ],
      });

      while ((await handle.query(delegationStatus)).waitingForApproval?.stepId !== 's2') {
        await new Promise(r => setTimeout(r, 20));
      }

      // Wait 2 hours (> 1h initial run key TTL) and sweep expired rows!
      await ctx.env.sleep('2 hours');
      await ctx.syncClock();
      await ctx.stores.sweepExpired();

      // Run row must still exist with Step 1's 60,000 used tokens!
      const runRows = await ctx.stores.runs.find(`wf-no-ticket-long-approval/${handle.firstExecutionRunId}`);
      assert.ok(runRows, 'run row must survive 2h approval wait even without ticket');
      assert.equal(runRows.usedTokens, 60_000);

      await handle.executeUpdate(approveStep, { args: [{ stepId: 's2', decision: 'approve' }] });
      const result = (await handle.result()) as DelegationFinalResult;

      assert.equal(result.status, 'failed');
      assert.equal(result.reason, 'token_budget_exceeded');
      assert.equal(result.steps.length, 2);
      assert.equal(result.steps[0].usedTokens, 60_000);
      assert.equal(result.steps[1].usedTokens, 50_000);
      assert.equal(result.usedTokens, 110_000);
    },
  );
});

test('Temporal: a stop during billing does not run the billing twice, and the history replays', async () => {
  const workflowId = 'wf-stop-during-billing';
  let stopped = false;
  await withWorker(
    {
      onRevokeRunKey: async env => {
        if (stopped) return;
        stopped = true;
        await env.client.workflow.getHandle(workflowId).executeUpdate(stopDelegation, { args: [{ reason: 'enough' }] });
      },
    },
    async ctx => {
      const handle = await ctx.env.client.workflow.start('delegationWorkflow', {
        taskQueue: ctx.taskQueue,
        workflowId,
        args: [
          {
            owner: 'user:default/alice',
            workspaceKey: 'alice',
            brief: { instructions: 'stop while the step is billed' },
            quota: { exempt: true },
            steps: [{ id: 'only', title: 'Only step', kind: 'agent', instructions: 'work' }],
          } satisfies DelegationWorkflowInput,
        ],
      });
      const result = (await handle.result()) as DelegationFinalResult;
      assert.equal(result.status, 'stopped');
      assert.equal(result.reason, 'enough');
      assert.equal(result.usedTokens, 100);
      assert.equal(result.toolCalls, 1);

      const history = await handle.fetchHistory();
      const events = history.events ?? [];
      const scheduled = events.map(event => event.activityTaskScheduledEventAttributes?.activityType?.name);
      const agentRan = scheduled.indexOf('testSandboxExec');
      // The later revokeRunKey belongs to the key of the final snapshot.
      assert.deepEqual(
        scheduled.slice(agentRan + 1).filter(name => name).slice(0, 3),
        ['revokeRunKey', 'runToolCallCount', 'issueRunKey'],
      );
      assert.equal(events.filter(event => event.activityTaskCancelRequestedEventAttributes).length, 0);
      assert.equal(events.filter(event => event.markerRecordedEventAttributes).length, 2);
      await Worker.runReplayHistory({ workflowBundle }, history, workflowId);
    },
  );
});

test('delegationWorkflow: a chain that finishes its last step over budget is completed', async () => {
  await withWorker({ revokeTokensPerCall: 17_886 }, async ({ env, taskQueue, sandboxSpecs }) => {
    const result = (await env.client.workflow.execute('delegationWorkflow', {
      taskQueue,
      workflowId: 'wf-last-step-over-budget',
      args: [
        {
          owner: 'user:default/alice',
          workspaceKey: 'alice',
          brief: { instructions: 'read one status' },
          quota: { exempt: true },
          limits: { maxTokens: 10_000 },
          steps: [{ id: 's1', title: 'read', kind: 'agent', role: 'researcher', instructions: 'read' }],
        } satisfies DelegationWorkflowInput,
      ],
    })) as DelegationFinalResult;

    assert.equal(result.status, 'completed');
    assert.equal(result.reason, undefined);
    assert.equal(result.usedTokens, 17_886);
    assert.equal(sandboxSpecs.length, 1);
    assert.match(sandboxSpecs[0], /No repository is checked out for this task/);
  });
});

test('delegationWorkflow: a limit of 500k tokens reaches the run key of the agent step', async () => {
  await withWorker({ useRealProxy: true, syncTimeWithTemporal: true }, async ({ env, stores, taskQueue }) => {
    const handle = await env.client.workflow.start('delegationWorkflow', {
      taskQueue,
      workflowId: 'wf-500k-tokens',
      args: [
        {
          owner: 'user:default/alice',
          workspaceKey: 'alice',
          brief: { instructions: 'read one status' },
          quota: { exempt: true },
          limits: { maxTokens: 500_000 },
          steps: [{ id: 's1', title: 'read', kind: 'agent', instructions: 'read' }],
        } satisfies DelegationWorkflowInput,
      ],
    });
    await handle.result();
    const row = await stores.runs.find(`wf-500k-tokens/${handle.firstExecutionRunId}`);
    assert.equal(row?.maxTokens, 500_000);
  });
});

// A `workflow` step that runs `codeAgentWorkflow` in the shared sandbox of the chain.
const SHARED_REPO = { repo: 'acme/app', baseBranch: 'main' };

function codeAgentStep(id: string, taskQueue: string) {
  return {
    id,
    title: id,
    kind: 'workflow' as const,
    entityRef: 'temporalworkflow:default/code-agent',
    target: {
      entityRef: 'temporalworkflow:default/code-agent',
      workflowType: 'codeAgentWorkflow',
      taskQueue,
      passWorkspaceLease: true,
    },
    input: { role: 'coder', ...SHARED_REPO, workspaceKey: 'alice', spec: `publish ${id}`, verifyCommands: ['npm test'] },
  };
}

const coderStep = (id: string) => ({
  id,
  title: id,
  kind: 'agent' as const,
  instructions: `edit ${id}`,
  ...SHARED_REPO,
});

/** Runs `fn` with the repository readable and search attributes off, as the test server registers none. */
async function withSharedRepo(fn: () => Promise<void>): Promise<void> {
  const keys = ['GIT_ALLOWED_REPOS', 'UPSERT_SEARCH_ATTRIBUTES'] as const;
  const previous = keys.map(key => process.env[key]);
  process.env.GIT_ALLOWED_REPOS = SHARED_REPO.repo;
  process.env.UPSERT_SEARCH_ATTRIBUTES = 'false';
  try {
    await fn();
  } finally {
    keys.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
  }
}

/** Waits for the question of a child, and fails with its state instead of hanging. */
async function questionOf(env: TestWorkflowEnvironment, workflowId: string): Promise<{ question?: string; reason?: string }> {
  const child = env.client.workflow.getHandle(workflowId);
  let last: unknown;
  for (let i = 0; i < 200; i++) {
    await new Promise(r => setTimeout(r, 50));
    const question = await child.query<{ question?: string; reason?: string } | undefined>('pendingQuestion').catch(error => {
      last = error;
      return undefined;
    });
    if (question) return question;
  }
  const status = await child.describe().then(d => d.status.name, String);
  throw new Error(`no question from ${workflowId}: ${status}; ${String(last)}`);
}

/** Activities that record what the parent and the child ask of the repository. */
function recordingGit() {
  const sources: unknown[] = [];
  const pushes: unknown[] = [];
  return {
    sources,
    pushes,
    activities: {
      sourceFor: async (args: unknown) => {
        sources.push(args);
        return {};
      },
      pushAndOpenPR: async (args: unknown) => {
        pushes.push(args);
        return { branchUrl: 'https://git.test/b', compareUrl: 'https://git.test/c', changeUrl: 'https://git.test/pr/1', sha: 'abc', files: ['a'] };
      },
    },
  };
}

type SandboxCall = { handle?: SandboxHandle; input?: RunAgentInput; taskId?: string; repo?: string; scratch?: boolean };

const planOf = (workflowId: string, steps: DelegationWorkflowInput['steps']): DelegationWorkflowInput => ({
  delegationId: workflowId,
  owner: 'user:default/alice',
  workspaceKey: 'alice',
  brief: { instructions: 'shared sandbox' },
  quota: { exempt: true },
  steps,
});

test('codeAgentWorkflow child in the shared sandbox: sees the earlier step, waits for a person, and hands back its result', async () => {
  await withSharedRepo(async () => {
    const git = recordingGit();
    const patchRef = { id: 'patch-child', bytes: 12, sha256: 'a'.repeat(64) };
    let childRounds = 0;
    let heartbeats = 0;
    await withWorker(
      {
        activities: base => ({
          ...git.activities,
          revokeRunKey: async () => ({ usedTokens: 100, inputTokens: 60, outputTokens: 40, cachedInputTokens: 30, cacheWriteTokens: 5 }),
          heartbeatWorkspaceLease: async (args: unknown) => {
            heartbeats += 1;
            return base.heartbeatWorkspaceLease(args);
          },
        }),
        onExec: (_handle, input) => {
          if (!input.spec.includes('publish publish')) return { summary: 'agent ok', artifacts: [], sessionId: 'ses_parent' };
          childRounds += 1;
          if (childRounds === 1) return { summary: 'blocked', artifacts: [], question: 'which config?', sessionId: 'ses_child' };
          return { summary: 'child edited', artifacts: [{ name: 'note', description: 'n' }], sessionId: 'ses_child', patchRef };
        },
      },
      async ctx => {
        const workflowId = 'wf-shared-after-agent';
        const handle = await ctx.env.client.workflow.start('delegationWorkflow', {
          taskQueue: ctx.taskQueue,
          workflowId,
          args: [planOf(workflowId, [coderStep('look'), codeAgentStep('publish', ctx.taskQueue), coderStep('after')])],
        });
        const child = ctx.env.client.workflow.getHandle(`${workflowId}/step-2-publish`);
        const question = await questionOf(ctx.env, `${workflowId}/step-2-publish`).catch(async error => {
          // The result of the chain says why the child ended.
          throw new Error(`${String(error)}\n${JSON.stringify(await handle.result())}`);
        });
        assert.match(question.question ?? '', /which config/);
        const beforeWait = heartbeats;
        await ctx.env.sleep('45 minutes');
        assert.ok(heartbeats > beforeWait, 'the lease is renewed while the child waits');
        await child.executeUpdate('humanAnswer', { args: [{ answer: 'the default one' }] });
        const result = (await handle.result()) as DelegationFinalResult;

        assert.equal(result.status, 'completed', JSON.stringify(result.steps));
        const calls = ctx.sandboxPayloads as SandboxCall[];
        const creates = calls.filter(call => call.taskId !== undefined && !call.handle && 'scratch' in call);
        assert.equal(creates.length, 1, 'the child creates no sandbox of its own');
        assert.equal(creates[0].repo, SHARED_REPO.repo);
        const execs = calls.filter(call => call.handle);
        assert.equal(execs[1].handle!.path, execs[0].handle!.path);
        assert.equal(execs[1].input!.sessionId, 'ses_parent', 'the child continues the session of the chain');
        assert.equal(git.pushes.length, 1);
        assert.equal(git.sources.length, 1, 'the child asks for no source of the sandbox that it is handed');
        assert.equal(calls.filter(call => 'snapshotUploadUrl' in call).length, 1, 'only the parent takes a snapshot');

        const published = result.steps[1] as DelegationFinalResult['steps'][number] & { output?: any };
        assert.equal(published.output.sessionId, 'ses_child');
        assert.ok(published.output.artifacts.some((a: { name: string }) => a.name === 'change'));
        assert.match(published.summary ?? '', /child edited/);
        assert.ok((published as { cacheWriteTokens?: number }).cacheWriteTokens! > 0);
        // The chain does not adopt the session of the child.
        assert.equal(execs.at(-1)!.input!.sessionId, 'ses_parent');
      },
    );
  });
});

test('codeAgentWorkflow child as the first step gets a sandbox of its repository and passes the frozen contract', async () => {
  await withSharedRepo(async () => {
    const git = recordingGit();
    await withWorker(
      {
        activities: () => git.activities,
        onExec: () => ({ summary: 'child edited', artifacts: [], patchRef: { id: 'p', bytes: 1, sha256: 'b'.repeat(64) } }),
      },
      async ctx => {
        const workflowId = 'wf-shared-first';
        const step = codeAgentStep('publish', ctx.taskQueue);
        const result = (await ctx.env.client.workflow.execute('delegationWorkflow', {
          taskQueue: ctx.taskQueue,
          workflowId,
          args: [planOf(workflowId, [{ ...step, target: { ...step.target, contract: CODE_AGENT_CONTRACT } }])],
        })) as DelegationFinalResult;

        assert.equal(result.status, 'completed', JSON.stringify(result.steps));
        const calls = ctx.sandboxPayloads as SandboxCall[];
        const creates = calls.filter(call => call.taskId !== undefined && !call.handle && 'scratch' in call);
        assert.equal(creates.length, 1);
        assert.equal(creates[0].scratch, false);
        assert.equal(creates[0].repo, SHARED_REPO.repo);
        assert.equal(git.pushes.length, 1);
      },
    );
  });
});

test('codeAgentWorkflow child: a write approval pauses it, and a verify that keeps failing fails the step', async () => {
  await withSharedRepo(async () => {
    const git = recordingGit();
    let listed = 0;
    let decided: { decision?: string } | undefined;
    await withWorker(
      {
        activities: () => ({
          ...git.activities,
          pendingWriteApprovals: async () => {
            listed += 1;
            return { pending: listed === 1 ? [{ id: 'w1', upstream: 'stub', tool: 'write', params: {} }] : [] };
          },
          decideWriteApprovals: async (args: { decision: string }) => {
            decided = args;
            return { updated: 1 };
          },
          testSandboxVerify: async () => ({ passed: false, steps: [], errorOutput: 'tests failed' }),
        }),
        onExec: () => ({ summary: 'child edited', artifacts: [], patchRef: { id: 'p', bytes: 1, sha256: 'c'.repeat(64) } }),
      },
      async ctx => {
        const workflowId = 'wf-shared-approval';
        const handle = await ctx.env.client.workflow.start('delegationWorkflow', {
          taskQueue: ctx.taskQueue,
          workflowId,
          args: [planOf(workflowId, [codeAgentStep('publish', ctx.taskQueue)])],
        });
        const child = ctx.env.client.workflow.getHandle(`${workflowId}/step-1-publish`);
        const question = await questionOf(ctx.env, `${workflowId}/step-1-publish`).catch(async error => {
          // The result of the chain says why the child ended.
          throw new Error(`${String(error)}\n${JSON.stringify(await handle.result())}`);
        });
        assert.equal(question.reason, 'write_approval');
        await child.executeUpdate('humanAnswer', { args: [{ answer: 'approve' }] });
        const result = (await handle.result()) as DelegationFinalResult;

        assert.equal(decided?.decision, 'approve');
        assert.equal(git.pushes.length, 0);
        // After the last round the child asks a person; without an answer the step fails.
        assert.equal(result.steps[0].status, 'failed', JSON.stringify(result.steps));
        assert.match(result.steps[0].error ?? '', /human_answer_timeout/);
      },
    );
  });
});

const publishPrStep = (id: string) => ({
  ...coderStep(id),
  instructions: `publish ${id}`,
  verifyCommands: ['npm test'],
  publishPr: true,
});

const CHILD_PATCH = { id: 'patch-child', bytes: 12, sha256: 'd'.repeat(64) };

test('publishPr runs as a codeAgentWorkflow child: it keeps the session, waits for a person, and its history replays', async () => {
  await withSharedRepo(async () => {
    const git = recordingGit();
    let childRounds = 0;
    await withWorker(
      {
        activities: () => git.activities,
        onExec: (_handle, input) => {
          if (!input.spec.includes('publish publish')) return { summary: 'agent ok', artifacts: [], sessionId: input.sessionId ?? 'ses_parent' };
          childRounds += 1;
          if (childRounds === 1) return { summary: 'blocked', artifacts: [], question: 'which config?', sessionId: 'ses_child' };
          return { summary: 'child edited', artifacts: [], sessionId: 'ses_child', patchRef: CHILD_PATCH };
        },
      },
      async ctx => {
        const workflowId = 'wf-publish-child';
        const handle = await ctx.env.client.workflow.start('delegationWorkflow', {
          taskQueue: ctx.taskQueue,
          workflowId,
          args: [planOf(workflowId, [coderStep('look'), publishPrStep('publish'), coderStep('after')])],
        });
        const childId = `${workflowId}/step-2-publish`;
        const question = await questionOf(ctx.env, childId).catch(async error => {
          throw new Error(`${String(error)}\n${JSON.stringify(await handle.result())}`);
        });
        assert.match(question.question ?? '', /which config/);
        await ctx.env.client.workflow.getHandle(childId).executeUpdate('humanAnswer', { args: [{ answer: 'the default one' }] });
        const result = (await handle.result()) as DelegationFinalResult;

        assert.equal(result.status, 'completed', JSON.stringify(result.steps));
        const calls = ctx.sandboxPayloads as SandboxCall[];
        const creates = calls.filter(call => call.taskId !== undefined && !call.handle && 'scratch' in call);
        assert.equal(creates.length, 1, 'the child works in the sandbox of the chain');
        const execs = calls.filter(call => call.handle);
        assert.equal(execs[1].input!.sessionId, 'ses_parent');
        assert.equal(execs.at(-1)!.input!.sessionId, 'ses_child', 'the chain continues the session of the child');
        assert.equal(git.sources.length, 1);
        assert.equal(git.pushes.length, 1);
        const push = git.pushes[0] as { branch: string; title: string };
        assert.match(push.branch, /^code-agent\/alice-[0-9a-f]{12}$/);
        assert.equal(push.title, 'publish');
        const published = result.steps[1] as DelegationFinalResult['steps'][number] & { output?: any };
        assert.equal(published.output.changeUrl, 'https://git.test/pr/1');
        const [snapshot] = calls.filter(call => 'snapshotUploadUrl' in call) as { pushedPatchSha256?: string }[];
        assert.equal(snapshot.pushedPatchSha256, CHILD_PATCH.sha256, 'the snapshot of the chain learns the pushed patch');

        // The child IDs come from the workflow ID, so the replay needs it.
        await Worker.runReplayHistory({ workflowBundle }, await handle.fetchHistory(), workflowId);
      },
    );
  });
});

test('publishPr as the first step: a verify that keeps failing without an answer fails the step and pushes nothing', async () => {
  await withSharedRepo(async () => {
    const git = recordingGit();
    await withWorker(
      {
        activities: () => ({
          ...git.activities,
          testSandboxVerify: async () => ({ passed: false, steps: [], errorOutput: 'tests failed' }),
        }),
        onExec: () => ({ summary: 'child edited', artifacts: [], patchRef: CHILD_PATCH }),
      },
      async ctx => {
        const workflowId = 'wf-publish-child-verify';
        const result = (await ctx.env.client.workflow.execute('delegationWorkflow', {
          taskQueue: ctx.taskQueue,
          workflowId,
          args: [planOf(workflowId, [publishPrStep('publish')])],
        })) as DelegationFinalResult;

        assert.equal(git.pushes.length, 0);
        assert.equal(result.steps[0].status, 'failed', JSON.stringify(result.steps));
        assert.match(result.steps[0].error ?? '', /human_answer_timeout/);
        const calls = ctx.sandboxPayloads as SandboxCall[];
        const creates = calls.filter(call => call.taskId !== undefined && !call.handle && 'scratch' in call);
        assert.equal(creates[0].scratch, false);
        assert.equal(creates[0].repo, SHARED_REPO.repo);
      },
    );
  });
});
