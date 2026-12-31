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

const REQUIRED_ACTIVITIES_BY_FIXTURE: Record<string, string[]> = {
  'code-agent-coder-success.json': [
    'verifyGrant',
    'issueRunKey',
    'sourceFor',
    'discoverSandboxes',
    'prepareWorkspace',
    'runAgent',
    'verifyWorkspace',
    'revokeRunKey',
    'pushAndOpenPR',
    'proposeRepoMemory',
    'cleanupWorkspace',
  ],
  'code-agent-question-answered.json': [
    'verifyGrant',
    'createWorkspace',
    'issueRunKey',
    'sourceFor',
    'discoverSandboxes',
    'prepareWorkspace',
    'runAgent',
    'heartbeatWorkspaceLease',
    'snapshotWorkspace',
    'commitWorkspaceSnapshot',
    'verifyWorkspace',
    'revokeRunKey',
    'releaseWorkspaceLease',
  ],
  'code-agent-verify-failed-answered.json': [
    'verifyGrant',
    'issueRunKey',
    'sourceFor',
    'discoverSandboxes',
    'prepareWorkspace',
    'runAgent',
    'verifyWorkspace',
    'revokeRunKey',
    'cleanupWorkspace',
  ],
  'code-agent-reauth.json': [
    'verifyGrant',
    'acceptTicket',
    'issueRunKey',
    'sourceFor',
    'discoverSandboxes',
    'prepareWorkspace',
    'runAgent',
    'reauthStatus',
    'acceptReauthTicket',
    'revokeRunKey',
    'cleanupWorkspace',
  ],
  'code-agent-write-and-repo-approval.json': [
    'verifyGrant',
    'createWorkspace',
    'issueRunKey',
    'sourceFor',
    'discoverSandboxes',
    'prepareWorkspace',
    'runAgent',
    'pendingWriteApprovals',
    'heartbeatWorkspaceLease',
    'decideWriteApprovals',
    'verifyWorkspace',
    'snapshotWorkspace',
    'commitWorkspaceSnapshot',
    'revokeRunKey',
    'releaseWorkspaceLease',
  ],
  'code-agent-stopped.json': [
    'verifyGrant',
    'issueRunKey',
    'sourceFor',
    'discoverSandboxes',
    'prepareWorkspace',
    'runAgent',
    'revokeRunKey',
    'cleanupWorkspace',
  ],
  'code-agent-cancelled.json': [
    'verifyGrant',
    'createWorkspace',
    'issueRunKey',
    'sourceFor',
    'discoverSandboxes',
    'prepareWorkspace',
    'runAgent',
    'heartbeatWorkspaceLease',
    'snapshotWorkspace',
    'commitWorkspaceSnapshot',
    'revokeRunKey',
    'releaseWorkspaceLease',
  ],
  'code-agent-timeout.json': [
    'verifyGrant',
    'issueRunKey',
    'sourceFor',
    'discoverSandboxes',
    'prepareWorkspace',
    'runAgent',
    'revokeRunKey',
    'cleanupWorkspace',
  ],
  'code-agent-workspace-resume-failover.json': [
    'verifyGrant',
    'claimWorkspaceLease',
    'issueRunKey',
    'sourceFor',
    'discoverSandboxes',
    'prepareWorkspace',
    'runAgent',
    'snapshotWorkspace',
    'commitWorkspaceSnapshot',
    'revokeRunKey',
    'releaseWorkspaceLease',
  ],
  'delegation-multistep-full.json': [
    'verifyGrant',
    'acceptDelegationAuth',
    'requestQuotaSlot',
    'createWorkspace',
    'extendDelegationRunExpiry',
    'heartbeatWorkspaceLease',
    'prepareChildDelegation',
    'snapshotWorkspace',
    'commitWorkspaceSnapshot',
    'cleanupWorkspace',
    'releaseWorkspaceLease',
    'deliverDelegationResult',
    'revokeDelegationAuth',
    'releaseQuotaSlot',
  ],
  'delegation-agent-step-limits.json': [
    'verifyGrant',
    'createWorkspace',
    'prepareChildDelegation',
    'heartbeatWorkspaceLease',
    'extendDelegationRunExpiry',
    'runAgent',
    'revokeRunKey',
    'snapshotWorkspace',
    'releaseWorkspaceLease',
  ],
  'delegation-circuit-breaker-and-stop.json': [
    'verifyGrant',
    'requestQuotaSlot',
    'runAgent',
    'releaseQuotaSlot',
  ],
  'delegation-publish-pr-child.json': [
    'verifyGrant',
    'createWorkspace',
    'runAgent',
    'revokeRunKey',
    'prepareChildDelegation',
    'heartbeatWorkspaceLease',
    'extendDelegationRunExpiry',
    'snapshotWorkspace',
    'releaseWorkspaceLease',
  ],
  'user-quota-fifo-queue.json': [
    'isWorkflowRunning',
  ],
  'delegation-stopped.json': [
    'verifyGrant',
    'requestQuotaSlot',
    'createWorkspace',
    'snapshotWorkspace',
    'commitWorkspaceSnapshot',
    'cleanupWorkspace',
    'releaseWorkspaceLease',
    'releaseQuotaSlot',
  ],
};

const EXPECTED_REPLAY_FIXTURES = Object.keys(REQUIRED_ACTIVITIES_BY_FIXTURE).sort();

test('Worker.runReplayHistory replays all 15 recorded scenario fixtures', async () => {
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
    'delegation-agent-step-limits.json': 'wf-rec-14-delegation-limits',
    'delegation-publish-pr-child.json': 'wf-rec-15-delegation-publish',
  };
  for (const file of files) {
    const raw = readFileSync(path.join(fixturesDir, file), 'utf8');
    const parsed = JSON.parse(raw) as {
      events?: Array<{
        eventType?: string;
        activityTaskScheduledEventAttributes?: { activityType?: { name?: string } };
        workflowExecutionUpdateAcceptedEventAttributes?: {
          acceptedRequest?: { input?: { name?: string } };
        };
        workflowExecutionCompletedEventAttributes?: {
          result?: { payloads?: Array<{ data?: string }> };
        };
      }>;
    };
    const scheduled = new Set<string>();
    for (const event of parsed.events ?? []) {
      if (event.eventType === 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED') {
        const name = event.activityTaskScheduledEventAttributes?.activityType?.name;
        if (name) scheduled.add(name);
      }
    }
    const missing = REQUIRED_ACTIVITIES_BY_FIXTURE[file].filter(name => !scheduled.has(name));
    assert.deepEqual(
      missing,
      [],
      `Fixture ${file} is missing required scheduled activities: ${missing.join(', ')}`,
    );

    if (file === 'delegation-stopped.json') {
      const events = parsed.events ?? [];
      const hasStopUpdateAccepted = events.some(
        event =>
          event.eventType === 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED' &&
          event.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.input?.name ===
            'stopDelegation',
      );
      assert.equal(
        hasStopUpdateAccepted,
        true,
        'delegation-stopped.json must contain EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED for stopDelegation',
      );

      const completedEvents = events.filter(
        event => event.eventType === 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED',
      );
      assert.ok(
        completedEvents.length > 0,
        'delegation-stopped.json must contain EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED',
      );
      const completedEvent = completedEvents[completedEvents.length - 1];
      const encodedPayload =
        completedEvent.workflowExecutionCompletedEventAttributes?.result?.payloads?.[0]?.data;
      if (typeof encodedPayload !== 'string') {
        assert.fail(
          'delegation-stopped.json completed event must include base64-encoded JSON result payload',
        );
      }
      const result = JSON.parse(Buffer.from(encodedPayload, 'base64').toString('utf8')) as {
        status?: string;
        reason?: string;
      };
      assert.equal(result.status, 'stopped');
      assert.equal(result.reason, 'operator requested stop');
    }

    const history = temporal.api.history.v1.History.fromObject(parsed);
    await Worker.runReplayHistory({ workflowBundle }, history, workflowIds[file] ?? file);
  }
});
