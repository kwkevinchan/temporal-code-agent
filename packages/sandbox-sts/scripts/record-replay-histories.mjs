import { strict as assert } from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApplicationFailure } from '@temporalio/activity';
import { WorkflowClient } from '@temporalio/client';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker } from '@temporalio/worker';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const { temporal } = require('@temporalio/proto');

const { ORCHESTRATOR_QUEUE, sandboxQueue } = require('@temporal-code-agent/core/config');
const workflowsPath = require.resolve('@temporal-code-agent/sandbox-sts/workflows');
const outDir = path.resolve(__dirname, '../src/__fixtures__/replay');

const SANDBOX_QUEUES = ['agent-sandbox-0', 'agent-sandbox-1'];
const OWNER = 'user:default/alice';
const WORKSPACE_ID = 'ws-0123456789abcdef0123456789abcdef';
const REPO = 'org/service';
const BASE_BRANCH = 'main';
const FAKE_PATCH_REF = {
  id: 'patch-0123456789abcdef',
  bytes: 128,
  sha256: 'a'.repeat(64),
};

const WORKER_IDENTITIES = {
  orchestrator: 'replay-recorder-orchestrator',
  'agent-sandbox-0': 'replay-recorder-sandbox-0',
  'agent-sandbox-1': 'replay-recorder-sandbox-1',
};
const CLIENT_IDENTITY = 'replay-recorder-client';

function sanitizeHistory(value) {
  if (Array.isArray(value)) {
    return value.map(sanitizeHistory);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (key === 'stackTrace' && typeof val === 'string') {
        out[key] = '';
      } else if (key === 'identity' && typeof val === 'string' && val.includes('@')) {
        out[key] = 'replay-recorder-identity';
      } else {
        out[key] = sanitizeHistory(val);
      }
    }
    return out;
  }
  return value;
}

function assertCleanHistoryJson(jsonText, filename) {
  const hostname = os.hostname();
  const username = os.userInfo().username;
  const forbidden = [
    ...(hostname ? [hostname] : []),
    ...(username ? [username] : []),
    '/home/',
    '/Users/',
    '/tmp/',
  ];
  for (const token of forbidden) {
    assert.equal(
      jsonText.includes(token),
      false,
      `Sanitized history ${filename} must not contain "${token}"`,
    );
  }
}

function writeHistory(filename, rawHistory) {
  const History = temporal.api.history.v1.History;
  const plain = History.toObject(rawHistory, {
    bytes: String,
    longs: String,
    enums: String,
  });
  const sanitized = sanitizeHistory(plain);
  const text = JSON.stringify(sanitized, null, 2) + '\n';
  assertCleanHistoryJson(text, filename);
  writeFileSync(path.join(outDir, filename), text, 'utf8');
  console.log(`recorded ${filename} (${Buffer.byteLength(text, 'utf8')} bytes)`);
}

function createFakeWorkspaceResponse(workspaceId = WORKSPACE_ID) {
  return {
    workspace: {
      id: workspaceId,
      owner: OWNER,
      latestSnapshot: {
        patchRef: FAKE_PATCH_REF,
        kind: 'git',
        baseCommit: '1'.repeat(40),
        opencodeSessionId: 'ses_replay_001',
        compression: 'gzip',
        createdAt: 1_700_000_000_000,
      },
    },
    lease: {
      leaseId: 'lease-0123456789abcdef0123456789abcdef',
      expiresAt: 1_900_000_000_000,
    },
    snapshotUrl: 'http://orchestrator.local/snapshots/download',
    snapshotUploadUrl: 'http://orchestrator.local/snapshots/upload',
    heartbeatUrl: 'http://orchestrator.local/leases/heartbeat',
    leaseHeartbeatMs: 60_000,
    leaseTtlMs: 300_000,
    maxSnapshotBytes: 64 * 1024 * 1024,
  };
}

async function withWorkers(env, client, workflowBundle, scenarioConfig, fn) {
  const state = {
    runAgentCalls: 0,
    prepareCalls: 0,
    reauthChecked: false,
    writeApprovalChecked: false,
    ...scenarioConfig.state,
  };

  const upsertSearchAttributes = scenarioConfig.upsertSearchAttributes ?? false;

  const orchestratorActivities = {
    async verifyGrant(args) {
      return {
        verified: true,
        jti: `jti-${args.workflowId ?? 'wf'}`,
        requestedBy: args.requestedBy ?? OWNER,
        approvedBy: args.approvedBy ?? OWNER,
        expiresAt: '2099-01-01T00:00:00Z',
        upsertSearchAttributes,
      };
    },
    async issueRunKey() {
      return {
        key: 'rk-replay-key',
        baseUrl: 'http://orchestrator.local/v1',
        mcpUrl: 'http://orchestrator.local/mcp',
      };
    },
    async revokeRunKey() {
      return { usedTokens: 100, toolCalls: 2 };
    },
    async runToolCallCount() {
      return { calls: 2, bytes: 256 };
    },
    async sourceFor() {
      return { bundleUrl: 'http://orchestrator.local/source/bundle' };
    },
    async discoverSandboxes() {
      return [...SANDBOX_QUEUES];
    },
    async acceptTicket() {
      return { accepted: true, refreshIntervalMs: 10 * 60 * 1000 };
    },
    async refreshUserTicket() {
      return { refreshed: true };
    },
    async reauthStatus() {
      if (scenarioConfig.triggerReauthOnce && !state.reauthChecked) {
        state.reauthChecked = true;
        return {
          pending: { reason: 'token_expired', requestedAt: 1_700_000_000_000 },
          trigger: 'user',
        };
      }
      return { pending: null };
    },
    async acceptReauthTicket() {
      return { accepted: true };
    },
    async clearReauth() {
      return { cleared: true };
    },
    async pendingWriteApprovals() {
      if (scenarioConfig.triggerWriteAndRepoApprovalOnce && !state.writeApprovalChecked) {
        state.writeApprovalChecked = true;
        return {
          pending: [
            {
              id: 'write-call-1',
              upstream: 'tracker',
              tool: 'create_issue',
              arguments: { title: 'Follow-up issue' },
            },
          ],
          repoAccess: [
            {
              id: 'repo-req-1',
              repo: 'org/shared-lib',
              branch: 'main',
              reason: 'Need shared types',
            },
          ],
          reposAdded: [],
        };
      }
      return { pending: [], repoAccess: [], reposAdded: [] };
    },
    async decideWriteApprovals() {
      return { decided: true };
    },
    async clearAddedRepos() {
      return { cleared: true };
    },
    async pushAndOpenPR() {
      return {
        branchUrl: 'https://git.example.com/org/service/branch/replay',
        changeUrl: 'https://git.example.com/org/service/pull/42',
        compareUrl: 'https://git.example.com/org/service/compare/main...replay',
        files: ['src/index.ts'],
      };
    },
    async countAgentRevisions() {
      return 0;
    },
    async branchLinks() {
      return {};
    },
    async proposeRepoMemory() {
      return {
        status: 'committed',
        sha: '2'.repeat(40),
        changeUrl: 'https://git.example.com/org/service/pull/42',
      };
    },
    async createWorkspace() {
      return createFakeWorkspaceResponse();
    },
    async claimWorkspaceLease(args) {
      return createFakeWorkspaceResponse(args.workspaceId ?? WORKSPACE_ID);
    },
    async verifyWorkspaceLease(args) {
      return createFakeWorkspaceResponse(args.workspaceId ?? WORKSPACE_ID);
    },
    async heartbeatWorkspaceLease(args) {
      return { leaseId: args.leaseId, expiresAt: 1_900_000_000_000 };
    },
    async commitWorkspaceSnapshot() {
      return { ok: true };
    },
    async releaseWorkspaceLease() {
      return { released: true };
    },
    async acceptDelegationAuth() {
      return { accepted: true };
    },
    async extendDelegationRunExpiry() {},
    async prepareChildDelegation() {
      return { grant: 'child-grant-replay', ticket: 'child-ticket-replay' };
    },
    async revokeDelegationAuth() {
      return { revoked: true };
    },
    async deliverDelegationResult() {
      return { delivered: true, statusCode: 200 };
    },
    async requestQuotaSlot(args) {
      if (scenarioConfig.onRequestQuotaSlot) {
        await scenarioConfig.onRequestQuotaSlot(args, client);
      } else {
        await client.getHandle(args.delegationWorkflowId).signal('quotaSlotGranted', {
          grantedAt: Date.now(),
        });
      }
    },
    async releaseQuotaSlot() {},
    async cancelQuotaRequest() {},
    async isWorkflowRunning() {
      return { running: true };
    },
  };

  const makeSandboxActivities = queueName => ({
    async prepareWorkspace(input) {
      state.prepareCalls += 1;
      if (scenarioConfig.onPrepareWorkspace) {
        return scenarioConfig.onPrepareWorkspace(queueName, input, state);
      }
      return {
        path: `/workspace/sessions/${input.workspaceKey}/${input.taskId ?? 'task'}`,
        sha: 'deadbeef',
        sandboxQueue: queueName,
        opencodeSessionId: 'ses_replay_001',
      };
    },
    async runAgent(input) {
      state.runAgentCalls += 1;
      if (scenarioConfig.onRunAgent) {
        return scenarioConfig.onRunAgent(queueName, input, state);
      }
      return {
        summary: 'completed agent step',
        artifacts: [],
        sessionId: 'ses_replay_001',
      };
    },
    async verifyWorkspace() {
      if (scenarioConfig.onVerifyWorkspace) {
        return scenarioConfig.onVerifyWorkspace(state);
      }
      return {
        passed: true,
        skipped: false,
        steps: [{ command: 'npm test', exitCode: 0 }],
      };
    },
    async snapshotWorkspace() {
      return {
        patchRef: FAKE_PATCH_REF,
        kind: 'git',
        baseCommit: '1'.repeat(40),
        opencodeSessionId: 'ses_replay_001',
        compression: 'gzip',
        createdAt: 1_700_000_000_000,
      };
    },
    async cleanupWorkspace() {
      return null;
    },
  });

  const workers = [
    await Worker.create({
      connection: env.nativeConnection,
      workflowBundle,
      taskQueue: ORCHESTRATOR_QUEUE,
      identity: WORKER_IDENTITIES.orchestrator,
      activities: orchestratorActivities,
    }),
    ...await Promise.all(
      SANDBOX_QUEUES.map(queue =>
        Worker.create({
          connection: env.nativeConnection,
          taskQueue: queue,
          identity: WORKER_IDENTITIES[queue],
          activities: makeSandboxActivities(queue),
        }),
      ),
    ),
  ];

  const runPromises = workers.map(w => w.run());
  try {
    return await fn(state);
  } finally {
    for (const w of workers) {
      w.shutdown();
    }
    await Promise.all(runPromises);
  }
}

async function waitForQuery(handle, queryName, predicate, maxAttempts = 100) {
  for (let i = 0; i < maxAttempts; i++) {
    const val = await handle.query(queryName);
    if (predicate(val)) return val;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for query ${queryName} condition`);
}

async function recordAll() {
  mkdirSync(outDir, { recursive: true });
  const workflowBundle = await bundleWorkflowCode({ workflowsPath });
  const env = await TestWorkflowEnvironment.createTimeSkipping();
  const client = new WorkflowClient({
    connection: env.connection,
    namespace: env.namespace,
    identity: CLIENT_IDENTITY,
  });

  // Register custom search attributes when supported by the time-skipping test server.
  // If unsupported, fall back to upsertSearchAttributes: false in fake verifyGrant.
  let hasSearchAttributes = false;
  try {
    const IndexedValueType = temporal.api.enums.v1.IndexedValueType;
    await env.connection.operatorService.addSearchAttributes({
      namespace: env.namespace,
      searchAttributes: {
        ApprovalPending: IndexedValueType.INDEXED_VALUE_TYPE_BOOL,
        ApprovalGroups: IndexedValueType.INDEXED_VALUE_TYPE_KEYWORD_LIST,
        ReauthPending: IndexedValueType.INDEXED_VALUE_TYPE_BOOL,
      },
    });
    hasSearchAttributes = true;
    console.log('registered custom search attributes on time-skipping test server');
  } catch (err) {
    console.log(
      `addSearchAttributes unavailable on time-skipping server (${err instanceof Error ? err.message : String(err)}); using upsertSearchAttributes: false`,
    );
  }

  try {
    // 1. code-agent-coder-success.json
    await withWorkers(
      env,
      client,
      workflowBundle,
      {
        upsertSearchAttributes: hasSearchAttributes,
        onRunAgent: () => ({
          summary: 'implemented feature and added tests',
          artifacts: [{ name: 'bash', description: 'npm test' }],
          patchRef: FAKE_PATCH_REF,
          memoryCandidates: 'Remember to keep workflow code deterministic.',
          sessionId: 'ses_replay_001',
        }),
      },
      async () => {
        const handle = await client.start('codeAgentWorkflow', {
          taskQueue: ORCHESTRATOR_QUEUE,
          workflowId: 'wf-rec-01-coder-success',
          args: [
            {
              role: 'coder',
              workspaceKey: 'billing',
              repo: REPO,
              baseBranch: BASE_BRANCH,
              spec: 'implement billing feature',
              delegation: { grant: 'grant-1', requestedBy: OWNER, approvedBy: OWNER },
            },
          ],
        });
        await handle.result();
        writeHistory('code-agent-coder-success.json', await handle.fetchHistory());
      },
    );

    // 2. code-agent-question-answered.json
    await withWorkers(
      env,
      client,
      workflowBundle,
      {
        upsertSearchAttributes: hasSearchAttributes,
        onRunAgent: (_q, _input, state) => {
          if (state.runAgentCalls === 1) {
            return {
              summary: 'need clarification before editing',
              artifacts: [],
              question: 'Should we keep backwards compatibility?',
              sessionId: 'ses_replay_001',
            };
          }
          return {
            summary: 'implemented with backwards compatibility',
            artifacts: [],
            patchRef: FAKE_PATCH_REF,
            sessionId: 'ses_replay_001',
          };
        },
      },
      async () => {
        const handle = await client.start('codeAgentWorkflow', {
          taskQueue: ORCHESTRATOR_QUEUE,
          workflowId: 'wf-rec-02-question-answered',
          args: [
            {
              role: 'coder',
              workspaceKey: 'billing',
              repo: REPO,
              baseBranch: BASE_BRANCH,
              spec: 'update api handler',
              workspace: {},
              delegation: { grant: 'grant-2', requestedBy: OWNER, approvedBy: OWNER },
            },
          ],
        });
        await waitForQuery(handle, 'pendingQuestion', p => p?.reason === 'agent_question');
        // Advance simulated time past one 10-minute wait lease renewal tick.
        await env.sleep(11 * 60 * 1000);
        await handle.executeUpdate('humanAnswer', {
          args: [{ answer: 'Yes, keep backwards compatibility.', answeredBy: OWNER }],
        });
        await handle.result();
        writeHistory('code-agent-question-answered.json', await handle.fetchHistory());
      },
    );

    // 3. code-agent-verify-failed-answered.json
    await withWorkers(
      env,
      client,
      workflowBundle,
      {
        upsertSearchAttributes: hasSearchAttributes,
        onRunAgent: (_q, _input, state) => ({
          summary: `attempt ${state.runAgentCalls}`,
          artifacts: [],
          patchRef: FAKE_PATCH_REF,
          sessionId: 'ses_replay_001',
        }),
        onVerifyWorkspace: state => {
          if (state.runAgentCalls <= 2) {
            return {
              passed: false,
              skipped: false,
              failedCommand: 'npm test',
              errorOutput: 'AssertionError: expected 1 to equal 2',
              steps: [{ command: 'npm test', exitCode: 1 }],
            };
          }
          return {
            passed: true,
            skipped: false,
            steps: [{ command: 'npm test', exitCode: 0 }],
          };
        },
      },
      async () => {
        const handle = await client.start('codeAgentWorkflow', {
          taskQueue: ORCHESTRATOR_QUEUE,
          workflowId: 'wf-rec-03-verify-failed-answered',
          args: [
            {
              role: 'coder',
              workspaceKey: 'billing',
              repo: REPO,
              baseBranch: BASE_BRANCH,
              spec: 'fix failing assertion',
              maxVerifyAttempts: 2,
              delegation: { grant: 'grant-3', requestedBy: OWNER, approvedBy: OWNER },
            },
          ],
        });
        await waitForQuery(handle, 'pendingQuestion', p => p?.reason === 'verify_failed');
        await handle.executeUpdate('humanAnswer', {
          args: [{ answer: 'Update the expected value to 2.', answeredBy: OWNER }],
        });
        await handle.result();
        writeHistory('code-agent-verify-failed-answered.json', await handle.fetchHistory());
      },
    );

    // 4. code-agent-reauth.json
    await withWorkers(
      env,
      client,
      workflowBundle,
      {
        upsertSearchAttributes: hasSearchAttributes,
        triggerReauthOnce: true,
        onRunAgent: (_q, _input, state) => ({
          summary: state.runAgentCalls === 1 ? 'paused for reauth' : 'completed after reauth',
          artifacts: [],
          sessionId: 'ses_replay_001',
        }),
      },
      async () => {
        const handle = await client.start('codeAgentWorkflow', {
          taskQueue: ORCHESTRATOR_QUEUE,
          workflowId: 'wf-rec-04-reauth',
          args: [
            {
              role: 'researcher',
              workspaceKey: 'billing',
              repo: REPO,
              baseBranch: BASE_BRANCH,
              spec: 'inspect auth flow',
              delegation: {
                grant: 'grant-4',
                ticket: 'enc-ticket-initial',
                requestedBy: OWNER,
                approvedBy: OWNER,
              },
            },
          ],
        });
        await waitForQuery(handle, 'pendingReauth', p => p !== undefined && p !== null);
        await handle.executeUpdate('reauth', {
          args: [{ ticket: 'enc-ticket-renewed' }],
        });
        await handle.result();
        writeHistory('code-agent-reauth.json', await handle.fetchHistory());
      },
    );

    // 5. code-agent-write-and-repo-approval.json
    await withWorkers(
      env,
      client,
      workflowBundle,
      {
        upsertSearchAttributes: hasSearchAttributes,
        triggerWriteAndRepoApprovalOnce: true,
        onRunAgent: (_q, _input, state) => ({
          summary: state.runAgentCalls === 1 ? 'requesting write and repo access' : 'completed after approval',
          artifacts: [],
          sessionId: 'ses_replay_001',
        }),
      },
      async () => {
        const handle = await client.start('codeAgentWorkflow', {
          taskQueue: ORCHESTRATOR_QUEUE,
          workflowId: 'wf-rec-05-write-repo-approval',
          args: [
            {
              role: 'researcher',
              workspaceKey: 'billing',
              repo: REPO,
              baseBranch: BASE_BRANCH,
              spec: 'check tracker and shared lib',
              delegation: { grant: 'grant-5', requestedBy: OWNER, approvedBy: OWNER },
            },
          ],
        });
        await waitForQuery(handle, 'pendingQuestion', p => p?.reason === 'write_approval');
        await handle.executeUpdate('humanAnswer', {
          args: [{ answer: 'approve', answeredBy: OWNER }],
        });
        await handle.result();
        writeHistory('code-agent-write-and-repo-approval.json', await handle.fetchHistory());
      },
    );

    // 6. code-agent-stopped.json
    await withWorkers(
      env,
      client,
      workflowBundle,
      {
        upsertSearchAttributes: hasSearchAttributes,
        onRunAgent: () => ({
          summary: 'asking question before continuing',
          artifacts: [],
          question: 'Proceed with migration?',
          sessionId: 'ses_replay_001',
        }),
      },
      async () => {
        const handle = await client.start('codeAgentWorkflow', {
          taskQueue: ORCHESTRATOR_QUEUE,
          workflowId: 'wf-rec-06-stopped',
          args: [
            {
              role: 'coder',
              workspaceKey: 'billing',
              repo: REPO,
              baseBranch: BASE_BRANCH,
              spec: 'run migration',
              delegation: { grant: 'grant-6', requestedBy: OWNER, approvedBy: OWNER },
            },
          ],
        });
        await waitForQuery(handle, 'pendingQuestion', p => p?.reason === 'agent_question');
        await handle.executeUpdate('stopRun', {
          args: [{ reason: 'cancelled by operator', stoppedBy: OWNER }],
        });
        const res = await handle.result();
        assert.equal(res.reason, 'stopped');
        writeHistory('code-agent-stopped.json', await handle.fetchHistory());
      },
    );

    // 7. code-agent-cancelled.json
    await withWorkers(
      env,
      client,
      workflowBundle,
      {
        upsertSearchAttributes: hasSearchAttributes,
        onRunAgent: () => ({
          summary: 'waiting for human answer',
          artifacts: [],
          question: 'Confirm rollout?',
          sessionId: 'ses_replay_001',
        }),
      },
      async () => {
        const handle = await client.start('codeAgentWorkflow', {
          taskQueue: ORCHESTRATOR_QUEUE,
          workflowId: 'wf-rec-07-cancelled',
          args: [
            {
              role: 'coder',
              workspaceKey: 'billing',
              repo: REPO,
              baseBranch: BASE_BRANCH,
              spec: 'rollout change',
              workspace: {},
              delegation: { grant: 'grant-7', requestedBy: OWNER, approvedBy: OWNER },
            },
          ],
        });
        await waitForQuery(handle, 'pendingQuestion', p => p?.reason === 'agent_question');
        await handle.cancel();
        try {
          await handle.result();
        } catch {
          // Expected cancellation error.
        }
        writeHistory('code-agent-cancelled.json', await handle.fetchHistory());
      },
    );

    // 8. code-agent-timeout.json
    await withWorkers(
      env,
      client,
      workflowBundle,
      {
        upsertSearchAttributes: hasSearchAttributes,
        onRunAgent: () => ({
          summary: 'waiting without answer',
          artifacts: [],
          question: 'Need answer?',
          sessionId: 'ses_replay_001',
        }),
      },
      async () => {
        const handle = await client.start('codeAgentWorkflow', {
          taskQueue: ORCHESTRATOR_QUEUE,
          workflowId: 'wf-rec-08-timeout',
          args: [
            {
              role: 'coder',
              workspaceKey: 'billing',
              repo: REPO,
              baseBranch: BASE_BRANCH,
              spec: 'timeout scenario',
              humanAnswerTimeoutHours: 1,
              delegation: { grant: 'grant-8', requestedBy: OWNER, approvedBy: OWNER },
            },
          ],
        });
        await waitForQuery(handle, 'pendingQuestion', p => p?.reason === 'agent_question');
        await env.sleep(61 * 60 * 1000);
        const res = await handle.result();
        assert.equal(res.reason, 'human_answer_timeout');
        writeHistory('code-agent-timeout.json', await handle.fetchHistory());
      },
    );

    // 9. code-agent-workspace-resume-failover.json
    const firstQueue = sandboxQueue('billing', SANDBOX_QUEUES);
    await withWorkers(
      env,
      client,
      workflowBundle,
      {
        upsertSearchAttributes: hasSearchAttributes,
        onPrepareWorkspace: (queueName, input, state) => {
          if (state.prepareCalls === 1 && queueName === firstQueue) {
            throw ApplicationFailure.create({
              message: 'shard down',
              type: 'SandboxShutdown',
              nonRetryable: true,
            });
          }
          return {
            path: `/workspace/sessions/${input.workspaceKey}/${input.taskId ?? 'task'}`,
            sha: 'deadbeef',
            sandboxQueue: queueName,
            opencodeSessionId: 'ses_replay_001',
          };
        },
        onRunAgent: () => ({
          summary: 'resumed on healthy shard',
          artifacts: [],
          sessionId: 'ses_replay_001',
        }),
      },
      async () => {
        const handle = await client.start('codeAgentWorkflow', {
          taskQueue: ORCHESTRATOR_QUEUE,
          workflowId: 'wf-rec-09-workspace-failover',
          args: [
            {
              role: 'researcher',
              workspaceKey: 'billing',
              repo: REPO,
              baseBranch: BASE_BRANCH,
              spec: 'resume workspace after shard down',
              workspace: { workspaceId: WORKSPACE_ID },
              delegation: { grant: 'grant-9', requestedBy: OWNER, approvedBy: OWNER },
            },
          ],
        });
        await handle.result();
        writeHistory('code-agent-workspace-resume-failover.json', await handle.fetchHistory());
      },
    );

    // 10. delegation-multistep-full.json
    await withWorkers(
      env,
      client,
      workflowBundle,
      {
        upsertSearchAttributes: hasSearchAttributes,
        onRunAgent: (_q, input) => ({
          summary: `agent ok: ${input.role}`,
          artifacts: [],
          sessionId: 'ses_replay_001',
        }),
      },
      async () => {
        const handle = await client.start('delegationWorkflow', {
          taskQueue: ORCHESTRATOR_QUEUE,
          workflowId: 'wf-rec-10-delegation-full',
          args: [
            {
              delegationId: 'del-full-10',
              owner: OWNER,
              workspaceKey: 'billing',
              brief: { instructions: 'Execute multi-step delegation plan' },
              delegation: { grant: 'grant-10', requestedBy: OWNER, approvedBy: OWNER },
              steps: [
                {
                  id: 'step-1',
                  title: 'Analyze repo',
                  kind: 'agent',
                  role: 'researcher',
                  instructions: 'Inspect the repository structure',
                },
                {
                  id: 'step-2',
                  title: 'Draft plan',
                  kind: 'agent',
                  role: 'researcher',
                  requiresApproval: true,
                  instructions: 'Draft the implementation plan',
                  dod: 'Plan approved by owner',
                },
                {
                  id: 'step-3',
                  title: 'Run child codeAgentWorkflow',
                  kind: 'workflow',
                  entityRef: 'component:default/code-agent',
                  target: {
                    entityRef: 'component:default/code-agent',
                    workflowType: 'codeAgentWorkflow',
                    taskQueue: ORCHESTRATOR_QUEUE,
                    passWorkspaceLease: true,
                  },
                  input: {
                    role: 'researcher',
                    workspaceKey: 'billing',
                    spec: 'summarize findings from child workflow',
                  },
                },
              ],
              resultDelivery: {
                webhookUrl: 'http://orchestrator.local/webhook',
              },
            },
          ],
        });
        await waitForQuery(handle, 'delegationStatus', s => s?.waitingForApproval?.stepId === 'step-2');
        await handle.executeUpdate('appendMessage', {
          args: [{ message: 'Keep the summary concise.', from: OWNER }],
        });
        await handle.executeUpdate('addStep', {
          args: [
            {
              step: {
                id: 'step-4',
                title: 'Final check',
                kind: 'agent',
                role: 'researcher',
                entityRef: 'component:default/code-agent',
                instructions: 'Verify final output',
                dod: 'All checks passed',
              },
            },
          ],
        });
        await handle.executeUpdate('approveStep', {
          args: [{ stepId: 'step-2', decision: 'approve', decidedBy: OWNER }],
        });
        const res = await handle.result();
        assert.equal(res.status, 'completed');
        assert.equal(res.steps.every(s => s.status === 'completed'), true);
        writeHistory('delegation-multistep-full.json', await handle.fetchHistory());
      },
    );

    // 11. delegation-circuit-breaker-and-stop.json
    await withWorkers(
      env,
      client,
      workflowBundle,
      {
        upsertSearchAttributes: hasSearchAttributes,
        onRunAgent: () => {
          throw ApplicationFailure.create({
            message: 'synthetic agent step failure',
            type: 'StepFailed',
            nonRetryable: true,
          });
        },
      },
      async () => {
        const handle = await client.start('delegationWorkflow', {
          taskQueue: ORCHESTRATOR_QUEUE,
          workflowId: 'wf-rec-11-delegation-cb',
          args: [
            {
              delegationId: 'del-cb-11',
              owner: OWNER,
              workspaceKey: 'billing',
              brief: { instructions: 'Trigger circuit breaker after 2 consecutive failures' },
              delegation: { grant: 'grant-11', requestedBy: OWNER, approvedBy: OWNER },
              limits: { circuitBreakerThreshold: 2 },
              steps: [
                {
                  id: 'fail-1',
                  title: 'Failing step 1',
                  kind: 'agent',
                  role: 'researcher',
                  instructions: 'Fail once',
                },
                {
                  id: 'fail-2',
                  title: 'Failing step 2',
                  kind: 'agent',
                  role: 'researcher',
                  instructions: 'Fail twice to trip circuit breaker',
                },
                {
                  id: 'never-run',
                  title: 'Skipped step',
                  kind: 'agent',
                  role: 'researcher',
                  instructions: 'Should not run',
                },
              ],
            },
          ],
        });
        const res = await handle.result();
        assert.equal(res.status, 'failed');
        assert.equal(res.circuitBreakerTripped, true);
        writeHistory('delegation-circuit-breaker-and-stop.json', await handle.fetchHistory());
      },
    );

    // 12. user-quota-fifo-queue.json
    await withWorkers(
      env,
      client,
      workflowBundle,
      {
        upsertSearchAttributes: hasSearchAttributes,
        onRunAgent: () => ({
          summary: 'holding workflow open for quota signal test',
          artifacts: [],
          question: 'Wait for quota test completion?',
          sessionId: 'ses_replay_001',
        }),
      },
      async () => {
        // Start two real open workflows so external quotaSlotGranted signals succeed
        // and userQuotaWorkflow records real grant -> queue -> promote -> idle-exit events.
        const holder1 = await client.start('codeAgentWorkflow', {
          taskQueue: ORCHESTRATOR_QUEUE,
          workflowId: 'wf-rec-12-holder-1',
          args: [
            {
              role: 'coder',
              workspaceKey: 'billing',
              repo: REPO,
              baseBranch: BASE_BRANCH,
              spec: 'quota holder 1',
              delegation: { grant: 'grant-12a', requestedBy: OWNER, approvedBy: OWNER },
            },
          ],
        });
        const holder2 = await client.start('codeAgentWorkflow', {
          taskQueue: ORCHESTRATOR_QUEUE,
          workflowId: 'wf-rec-12-holder-2',
          args: [
            {
              role: 'coder',
              workspaceKey: 'billing',
              repo: REPO,
              baseBranch: BASE_BRANCH,
              spec: 'quota holder 2',
              delegation: { grant: 'grant-12b', requestedBy: OWNER, approvedBy: OWNER },
            },
          ],
        });
        await waitForQuery(holder1, 'pendingQuestion', p => p?.reason === 'agent_question');
        await waitForQuery(holder2, 'pendingQuestion', p => p?.reason === 'agent_question');

        const quotaHandle = await client.start('userQuotaWorkflow', {
          taskQueue: ORCHESTRATOR_QUEUE,
          workflowId: 'wf-rec-12-user-quota',
          args: [{ owner: OWNER, maxConcurrent: 1 }],
        });

        await quotaHandle.signal('requestQuotaSlot', {
          delegationWorkflowId: 'wf-rec-12-holder-1',
          maxConcurrent: 1,
        });
        await waitForQuery(
          quotaHandle,
          'quotaState',
          s => s.active.includes('wf-rec-12-holder-1'),
        );

        await quotaHandle.signal('requestQuotaSlot', {
          delegationWorkflowId: 'wf-rec-12-holder-2',
          maxConcurrent: 1,
        });
        await waitForQuery(
          quotaHandle,
          'quotaState',
          s => s.active.includes('wf-rec-12-holder-1') && s.queue.includes('wf-rec-12-holder-2'),
        );

        await quotaHandle.signal('releaseQuotaSlot', {
          delegationWorkflowId: 'wf-rec-12-holder-1',
        });
        await waitForQuery(
          quotaHandle,
          'quotaState',
          s => s.active.includes('wf-rec-12-holder-2') && s.queue.length === 0,
        );

        await quotaHandle.signal('releaseQuotaSlot', {
          delegationWorkflowId: 'wf-rec-12-holder-2',
        });

        // Allow time-skipping to advance past the 10-minute idle exit timer.
        await env.sleep(11 * 60 * 1000);
        const res = await quotaHandle.result();
        assert.deepEqual(res.active, []);
        assert.deepEqual(res.queue, []);
        writeHistory('user-quota-fifo-queue.json', await quotaHandle.fetchHistory());

        await holder1.executeUpdate('stopRun', { args: [{ reason: 'done', stoppedBy: OWNER }] });
        await holder2.executeUpdate('stopRun', { args: [{ reason: 'done', stoppedBy: OWNER }] });
        await Promise.all([holder1.result(), holder2.result()]);
      },
    );
  } finally {
    await env.teardown();
  }
}

recordAll().catch(err => {
  console.error(err);
  process.exit(1);
});
