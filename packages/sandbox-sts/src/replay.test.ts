import { strict as assert } from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { temporal } from '@temporalio/proto';
import { bundleWorkflowCode, ReplayError, Worker } from '@temporalio/worker';
import { ORCHESTRATOR_QUEUE, sandboxQueue } from '@temporal-code-agent/core/config';

function jsonPayload(value: unknown) {
  return {
    metadata: { encoding: Buffer.from('json/plain') },
    data: Buffer.from(JSON.stringify(value)),
  };
}

function buildReplayHistory(options: {
  includeDiscover: boolean;
  discoveredSandboxes: string[];
  scheduledSandboxQueue: string;
}) {
  const events: Record<string, unknown>[] = [];
  const EventType = temporal.api.enums.v1.EventType;
  const TaskQueueKind = temporal.api.enums.v1.TaskQueueKind;
  let id = 1;
  const push = (event: Record<string, unknown>) => {
    const eventId = id++;
    events.push({ eventId, eventTime: { seconds: 1_700_000_000 + eventId, nanos: 0 }, ...event });
    return eventId;
  };

  const input = {
    role: 'researcher',
    workspaceKey: 'billing',
    repo: 'owner/repo',
    baseBranch: 'main',
    spec: 'explain routing',
  };

  push({
    eventType: EventType.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED,
    workflowExecutionStartedEventAttributes: {
      workflowType: { name: 'codeAgentWorkflow' },
      taskQueue: { name: ORCHESTRATOR_QUEUE, kind: TaskQueueKind.TASK_QUEUE_KIND_NORMAL },
      input: { payloads: [jsonPayload(input)] },
      workflowTaskTimeout: { seconds: 10, nanos: 0 },
      originalExecutionRunId: '01950000-0000-7000-8000-abcdef123456',
      firstExecutionRunId: '01950000-0000-7000-8000-abcdef123456',
    },
  });

  let activitySeq = 1;
  const stepActivity = (activityType: string, taskQueue: string, result: unknown) => {
    const wtScheduled = push({
      eventType: EventType.EVENT_TYPE_WORKFLOW_TASK_SCHEDULED,
      workflowTaskScheduledEventAttributes: {
        taskQueue: { name: ORCHESTRATOR_QUEUE, kind: TaskQueueKind.TASK_QUEUE_KIND_NORMAL },
      },
    });
    const wtStarted = push({
      eventType: EventType.EVENT_TYPE_WORKFLOW_TASK_STARTED,
      workflowTaskStartedEventAttributes: { scheduledEventId: wtScheduled },
    });
    const wtCompleted = push({
      eventType: EventType.EVENT_TYPE_WORKFLOW_TASK_COMPLETED,
      workflowTaskCompletedEventAttributes: {
        scheduledEventId: wtScheduled,
        startedEventId: wtStarted,
      },
    });
    const actScheduled = push({
      eventType: EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
      activityTaskScheduledEventAttributes: {
        activityId: String(activitySeq++),
        activityType: { name: activityType },
        taskQueue: { name: taskQueue, kind: TaskQueueKind.TASK_QUEUE_KIND_NORMAL },
        workflowTaskCompletedEventId: wtCompleted,
      },
    });
    const actStarted = push({
      eventType: EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED,
      activityTaskStartedEventAttributes: { scheduledEventId: actScheduled },
    });
    push({
      eventType: EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED,
      activityTaskCompletedEventAttributes: {
        scheduledEventId: actScheduled,
        startedEventId: actStarted,
        result: { payloads: [jsonPayload(result)] },
      },
    });
  };

  stepActivity('verifyGrant', ORCHESTRATOR_QUEUE, {
    verified: true,
    jti: 'jti-1',
    requestedBy: 'user:default/alice',
    approvedBy: 'user:default/alice',
    expiresAt: '2099-01-01T00:00:00Z',
  });
  stepActivity('issueRunKey', ORCHESTRATOR_QUEUE, {
    key: 'rk-replay',
    baseUrl: 'http://orchestrator:8080/v1',
  });
  stepActivity('sourceFor', ORCHESTRATOR_QUEUE, {});
  if (options.includeDiscover) {
    stepActivity('discoverSandboxes', ORCHESTRATOR_QUEUE, options.discoveredSandboxes);
  }
  stepActivity('prepareWorkspace', options.scheduledSandboxQueue, {
    path: '/workspace/sessions/billing/abcdef123456',
    sha: 'deadbeef',
  });
  stepActivity('runAgent', options.scheduledSandboxQueue, {
    summary: 'answer from replay',
    artifacts: [],
  });
  stepActivity('revokeRunKey', ORCHESTRATOR_QUEUE, { usedTokens: 123 });
  stepActivity('cleanupWorkspace', options.scheduledSandboxQueue, null);

  const wtScheduled = push({
    eventType: EventType.EVENT_TYPE_WORKFLOW_TASK_SCHEDULED,
    workflowTaskScheduledEventAttributes: {
      taskQueue: { name: ORCHESTRATOR_QUEUE, kind: TaskQueueKind.TASK_QUEUE_KIND_NORMAL },
    },
  });
  const wtStarted = push({
    eventType: EventType.EVENT_TYPE_WORKFLOW_TASK_STARTED,
    workflowTaskStartedEventAttributes: { scheduledEventId: wtScheduled },
  });
  const wtCompleted = push({
    eventType: EventType.EVENT_TYPE_WORKFLOW_TASK_COMPLETED,
    workflowTaskCompletedEventAttributes: {
      scheduledEventId: wtScheduled,
      startedEventId: wtStarted,
    },
  });
  push({
    eventType: EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED,
    workflowExecutionCompletedEventAttributes: {
      workflowTaskCompletedEventId: wtCompleted,
      result: { payloads: [jsonPayload({ summary: 'answer from replay', artifacts: [], usedTokens: 123 })] },
    },
  });

  return temporal.api.history.v1.History.fromObject({ events });
}

test('Worker.runReplayHistory replays recorded discoverSandboxes history and detects missing discovery', async () => {
  const discovered = ['agent-sandbox-0', 'agent-sandbox-1', 'agent-sandbox-2'];
  const expectedQueue = sandboxQueue('billing', discovered);
  const workflowBundle = await bundleWorkflowCode({ workflowsPath: require.resolve('./workflows') });

  // History containing recorded discoverSandboxes activity replays cleanly in Temporal Core.
  await Worker.runReplayHistory(
    { workflowBundle },
    buildReplayHistory({
      includeDiscover: true,
      discoveredSandboxes: discovered,
      scheduledSandboxQueue: expectedQueue,
    }),
    'wf-replay-ok',
  );

  // History without discoverSandboxes fails ReplayError (proving discovery comes from recorded history).
  await assert.rejects(
    Worker.runReplayHistory(
      { workflowBundle },
      buildReplayHistory({
        includeDiscover: false,
        discoveredSandboxes: discovered,
        scheduledSandboxQueue: expectedQueue,
      }),
      'wf-replay-missing-discover',
    ),
    ReplayError,
  );
});

const EXPECTED_REPLAY_FIXTURES = [
  'code-agent-cancelled.json',
  'code-agent-coder-success.json',
  'code-agent-question-answered.json',
  'code-agent-reauth.json',
  'code-agent-stopped.json',
  'code-agent-timeout.json',
  'code-agent-verify-failed-answered.json',
  'code-agent-workspace-resume-failover.json',
  'code-agent-write-and-repo-approval.json',
  'delegation-circuit-breaker-and-stop.json',
  'delegation-multistep-full.json',
  'user-quota-fifo-queue.json',
].sort();

test('Worker.runReplayHistory replays all 12 recorded scenario fixtures', async () => {
  const fixturesDir = path.resolve(__dirname, '../src/__fixtures__/replay');
  const files = readdirSync(fixturesDir)
    .filter(name => name.endsWith('.json'))
    .sort();
  assert.deepEqual(files, EXPECTED_REPLAY_FIXTURES);

  const workflowBundle = await bundleWorkflowCode({
    workflowsPath: require.resolve('@temporal-code-agent/sandbox-sts/workflows'),
  });

  const workflowIds: Record<string, string> = {
    'delegation-multistep-full.json': 'wf-rec-10-delegation-full',
  };
  for (const file of files) {
    const raw = readFileSync(path.join(fixturesDir, file), 'utf8');
    const history = temporal.api.history.v1.History.fromObject(JSON.parse(raw));
    await Worker.runReplayHistory({ workflowBundle }, history, workflowIds[file] ?? file);
  }
});
