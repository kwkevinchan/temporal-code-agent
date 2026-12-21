import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ActivityFailure, ApplicationFailure, TimeoutFailure } from '@temporalio/workflow';
import { MAX_SANDBOX_RETRIES, runCodeAgentWorkflow, type CodeAgentWorkflowDeps } from '@temporal-code-agent/core/codeAgent';
import { sandboxQueue, type PatchRef } from '@temporal-code-agent/core/config';
import type { VerifyGrantInput } from '@temporal-code-agent/core/grant';
import { createStatefulSetSandboxProvider } from './statefulSetProvider';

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

function makeDeps(sandboxProvider: CodeAgentWorkflowDeps['sandboxProvider']) {
  const events: string[] = [];
  const calls = {
    verified: [] as VerifyGrantInput[],
    issued: [] as Array<{ runId: string; ttlSeconds: number; maxTokens: number }>,
    revoked: [] as string[],
    pushed: [] as Array<{
      repo: string;
      baseBranch: string;
      branch: string;
      patchRef: PatchRef;
      title: string;
      revise?: boolean;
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

  const deps: CodeAgentWorkflowDeps = {
    orchestrator: {
      async verifyGrant(args) {
        events.push('verifyGrant');
        calls.verified.push(args);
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
        return { key: 'rk-test', baseUrl: 'http://orchestrator:8080/v1' };
      },
      async sourceFor(args) {
        return { bundleUrl: `http://orchestrator:8080/bundle/${args.repo}/${args.branch}` };
      },
      async revokeRunKey(args) {
        events.push('revokeRunKey');
        calls.revoked.push(args.runId);
        return { usedTokens: 4321 };
      },
      async acceptTicket() {
        return { accepted: false };
      },
      async refreshUserTicket() {
        return { ok: true };
      },
      async reauthStatus() {
        return { trigger: 'automatic' as const };
      },
      async acceptReauthTicket() {
        return { accepted: false };
      },
      async clearReauth() {},
      async pendingWriteApprovals() {
        return { pending: [] };
      },
      async decideWriteApprovals() {
        return { updated: 0 };
      },
      async clearAddedRepos() {},
    },
    git: {
      async pushAndOpenPR(args) {
        events.push('pushAndOpenPR');
        calls.pushed.push(args);
        return {
          branchUrl: `https://github.com/${args.repo}/tree/${args.branch}`,
          compareUrl: `https://github.com/${args.repo}/compare/${args.baseBranch}...${args.branch}`,
          sha: 'abc1234',
          files: ['src/hello.ts'],
        };
      },
      async countAgentRevisions() {
        events.push('countAgentRevisions');
        return 0;
      },
    },
    sandboxProvider: trackedProvider,
    workflowInfo: () => ({
      workflowId: 'wf-demo-1',
      runId: '01950000-0000-7000-8000-abcdef123456',
    }),
    nonCancellable: fn => fn(),
  };

  return { deps, calls, events };
}

function makeTimeoutError(timeoutType: 'HEARTBEAT' | 'SCHEDULE_TO_START') {
  const cause = new TimeoutFailure(`activity timed out (${timeoutType})`, undefined, timeoutType);
  return new ActivityFailure('Activity task timed out', 'runAgent', '1', undefined, undefined, cause);
}

function makeShutdownError(activityType = 'runAgent') {
  const cause = ApplicationFailure.retryable('sandbox worker shutting down', 'SandboxShutdown');
  return new ActivityFailure('Activity task failed', activityType, '1', undefined, undefined, cause);
}

test('StatefulSetSandboxProvider fails over to another shard on SandboxShutdown (graceful pod delete)', async () => {
  const pool = ['agent-sandbox-0', 'agent-sandbox-1', 'agent-sandbox-2'];
  const firstQueue = sandboxQueue('billing', pool);
  const pickedQueues: string[] = [];
  let discoverCalls = 0;

  const provider = createStatefulSetSandboxProvider({
    discoverSandboxes: async () => {
      discoverCalls += 1;
      return pool;
    },
    activitiesForQueue: queue => ({
      prepare: {
        async prepareWorkspace() {
          pickedQueues.push(queue);
          return { path: `/workspace/${queue}`, sha: 'abc' };
        },
      },
      agent: {
        async runAgent() {
          if (queue === firstQueue) throw makeShutdownError();
          return { summary: `recovered after pod delete on ${queue}`, artifacts: [] };
        },
      },
    }),
  });

  const { deps, calls } = makeDeps(provider);
  const result = await runCodeAgentWorkflow(
    [
      {
        role: 'researcher',
        workspaceKey: 'billing',
        repo: 'owner/repo',
        baseBranch: 'main',
        spec: 'Explain routing',
      },
    ],
    deps,
  );

  assert.equal(discoverCalls, 2);
  assert.equal(pickedQueues.length, 2);
  assert.equal(pickedQueues[0], firstQueue);
  assert.notEqual(pickedQueues[1], firstQueue, 'must fail over to a different shard on SandboxShutdown');
  assert.equal(result.summary, `recovered after pod delete on ${pickedQueues[1]}`);
  assert.equal(calls.revoked.length, 1);
});

test('StatefulSetSandboxProvider fails over on HEARTBEAT timeout and stops after 2 retries on SCHEDULE_TO_START', async () => {
  const pool = ['agent-sandbox-0', 'agent-sandbox-1', 'agent-sandbox-2'];
  const firstQueue = sandboxQueue('billing', pool);
  const pickedQueues: string[] = [];

  const hbProvider = createStatefulSetSandboxProvider({
    discoverSandboxes: async () => pool,
    activitiesForQueue: queue => ({
      prepare: {
        async prepareWorkspace() {
          pickedQueues.push(queue);
          return { path: `/workspace/${queue}`, sha: 'abc' };
        },
      },
      agent: {
        async runAgent() {
          if (queue === firstQueue) throw makeTimeoutError('HEARTBEAT');
          return { summary: `recovered on ${queue}`, artifacts: [] };
        },
      },
    }),
  });
  const hb = makeDeps(hbProvider);
  const hbRes = await runCodeAgentWorkflow(
    [{ role: 'researcher', workspaceKey: 'billing', repo: 'owner/repo', baseBranch: 'main', spec: 'q' }],
    hb.deps,
  );
  assert.equal(pickedQueues.length, 2);
  assert.notEqual(pickedQueues[1], firstQueue);
  assert.equal(hbRes.summary, `recovered on ${pickedQueues[1]}`);

  let discoverCalls = 0;
  const deadProvider = createStatefulSetSandboxProvider({
    discoverSandboxes: async () => {
      discoverCalls += 1;
      return pool;
    },
    activitiesForQueue: () => ({
      prepare: {
        async prepareWorkspace() {
          throw makeTimeoutError('SCHEDULE_TO_START');
        },
      },
      agent: {
        async runAgent() {
          throw new Error('never reached');
        },
      },
    }),
  });
  const dead = makeDeps(deadProvider);
  await assert.rejects(
    runCodeAgentWorkflow(
      [{ role: 'researcher', workspaceKey: 'billing', repo: 'owner/repo', baseBranch: 'main', spec: 'q' }],
      dead.deps,
    ),
    /Activity task timed out/,
  );
  assert.equal(discoverCalls, MAX_SANDBOX_RETRIES + 1);
  assert.equal(dead.calls.revoked.length, 1);
});

test('StatefulSetSandboxProvider fails over coder verify loop after round 1 verify fails and round 2 exec hits SandboxShutdown', async () => {
  const pool = ['agent-sandbox-0', 'agent-sandbox-1', 'agent-sandbox-2'];
  const firstQueue = sandboxQueue('billing', pool);
  const pickedQueues: string[] = [];
  const specsByQueue = new Map<string, string[]>();
  let firstQueueExecs = 0;

  const provider = createStatefulSetSandboxProvider({
    discoverSandboxes: async () => pool,
    activitiesForQueue: queue => ({
      prepare: {
        async prepareWorkspace() {
          pickedQueues.push(queue);
          return { path: `/workspace/${queue}`, sha: 'abc' };
        },
      },
      agent: {
        async runAgent(input) {
          const list = specsByQueue.get(queue) ?? [];
          list.push(input.spec);
          specsByQueue.set(queue, list);
          if (queue === firstQueue) {
            firstQueueExecs += 1;
            if (firstQueueExecs === 2) {
              throw makeShutdownError('runAgent');
            }
          }
          return {
            summary: `coded on ${queue}`,
            artifacts: [{ name: 'bash', description: `ran on ${queue}` }],
            patchRef: queue === firstQueue ? samplePatchRef : round2PatchRef,
          };
        },
      },
      verify: {
        async verifyWorkspace() {
          if (queue === firstQueue) {
            return {
              passed: false,
              steps: [{ command: 'npm test', ok: false, exitCode: 1, output: 'round 1 failure on dying shard' }],
              failedCommand: 'npm test',
              errorOutput: 'round 1 failure on dying shard',
            };
          }
          return {
            passed: true,
            steps: [{ command: 'npm test', ok: true, exitCode: 0, output: 'ok' }],
          };
        },
      },
    }),
  });

  const { deps, calls, events } = makeDeps(provider);
  const result = await runCodeAgentWorkflow([baseCoderInput], deps);

  assert.equal(pickedQueues.length, 2);
  assert.equal(pickedQueues[0], firstQueue);
  assert.notEqual(pickedQueues[1], firstQueue);
  const secondQueue = pickedQueues[1];
  assert.equal(
    specsByQueue.get(secondQueue)?.[0],
    baseCoderInput.spec,
    'new shard first exec must receive the original spec, not retry spec from dead shard',
  );
  assert.equal(
    events.filter(e => e === 'kill').length,
    2,
    'must kill the dead shard handle during failover and kill the surviving handle in finally',
  );
  assert.equal(calls.pushed.length, 1);
  assert.deepEqual(calls.pushed[0].patchRef, round2PatchRef);
  assert.ok(result.summary.includes(`coded on ${secondQueue}`));
  const verifyArtifacts = result.artifacts.filter(a => a.name === 'verify');
  assert.equal(verifyArtifacts.length, 1, 'old shard artifacts must be cleared on failover');
  assert.ok(
    verifyArtifacts[0].description?.includes('round 1/3: passed'),
    `new shard round count must restart from 1, got: ${verifyArtifacts[0].description}`,
  );
  assert.equal(calls.revoked.length, 1);
});

test('StatefulSetSandboxProvider.kill invokes cleanupWorkspace on the shard', async () => {
  const cleanedPaths: string[] = [];
  const provider = createStatefulSetSandboxProvider({
    discoverSandboxes: async () => ['agent-sandbox-0'],
    activitiesForQueue: () => ({
      prepare: {
        async prepareWorkspace() {
          return { path: '/workspace/sessions/billing/task1', sha: 'abc' };
        },
      },
      agent: {
        async runAgent() {
          return { summary: 'ok', artifacts: [] };
        },
      },
      cleanup: {
        async cleanupWorkspace(input) {
          cleanedPaths.push(input.path);
        },
      },
    }),
  });

  const handle = await provider.create({
    workspaceKey: 'billing',
    repo: 'o/r',
    baseBranch: 'main',
    taskId: 'task1',
  });
  await provider.kill(handle);
  assert.deepEqual(cleanedPaths, ['/workspace/sessions/billing/task1']);
});
