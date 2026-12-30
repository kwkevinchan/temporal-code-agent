import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const { TestWorkflowEnvironment } = require('@temporalio/testing');
const { Worker } = require('@temporalio/worker');
const { startSandboxWorker } = require('@temporal-code-agent/sandbox-sts/main');
const { sandboxToken } = require('@temporal-code-agent/core/sandboxAuth');
const { LlmProxy } = require('../dist/adapters/http/orchestratorHttpServer.js');
const { SandboxDispatcher } = require('../dist/adapters/sandbox-dispatch/sandboxDispatcher.js');

const SECRET = 'sandbox-secret-for-tests-0123456789';
const WORKFLOW_QUEUE = 'sandbox-dispatch-test';

/** What the fake activities of the current test do. */
let behaviour;
let env;
let proxy;
let dispatcher;
let workflowWorker;
let workflowRun;
let sandboxRun;
let dir;
const stopSandbox = new AbortController();

before(async () => {
  // TEMPORAL_CLI_PATH skips the download of the dev server.
  const path = process.env.TEMPORAL_CLI_PATH;
  env = await TestWorkflowEnvironment.createLocal(
    path ? { server: { executable: { type: 'existing-path', path } } } : {},
  );
  dispatcher = new SandboxDispatcher({
    connection: env.connection,
    namespace: env.namespace ?? 'default',
    secret: SECRET,
  });
  proxy = new LlmProxy({
    upstreamBaseUrl: 'http://127.0.0.1:1/v1',
    upstreamKey: 'unused',
    model: 'test-model',
    sandboxDispatch: dispatcher,
  });
  const port = await proxy.listen(0, '127.0.0.1');
  workflowWorker = await Worker.create({
    connection: env.nativeConnection,
    namespace: env.namespace ?? 'default',
    taskQueue: WORKFLOW_QUEUE,
    workflowsPath: require.resolve('./fixtures/sandbox-dispatch-workflows.js'),
  });
  workflowRun = workflowWorker.run();

  dir = await mkdtemp(join(tmpdir(), 'sandbox-dispatch-'));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, sandboxToken(SECRET, 0));
  sandboxRun = startSandboxWorker({
    env: {
      AGENT_RUNNER: 'fake',
      ORCHESTRATOR_URL: `http://127.0.0.1:${port}`,
      SANDBOX_AUTH_TOKEN_FILE: tokenFile,
    },
    signal: stopSandbox.signal,
    activitiesFor: context =>
      Object.fromEntries(
        ['prepareWorkspace', 'verifyWorkspace', 'runAgent', 'cleanupWorkspace', 'snapshotWorkspace'].map(name => [
          name,
          input => behaviour(name, input, context),
        ]),
      ),
  });
});

after(async () => {
  stopSandbox.abort();
  await sandboxRun;
  dispatcher?.close();
  await proxy?.close();
  workflowWorker?.shutdown();
  await workflowRun;
  await env?.teardown();
  if (dir) await rm(dir, { recursive: true, force: true });
});

const start = (workflow, id) => env.client.workflow.start(workflow, { taskQueue: WORKFLOW_QUEUE, workflowId: id });

test('the five sandbox activities run through the orchestrator, and heartbeats keep a long run alive', async () => {
  behaviour = async (name, input, context) => {
    if (name === 'runAgent') {
      // Longer than the heartbeat timeout of the workflow.
      for (let beat = 0; beat < 10; beat += 1) {
        context.heartbeat('running');
        await delay(500);
      }
    }
    return name === 'cleanupWorkspace' ? undefined : { name, step: input.step };
  };
  const handle = await start('allSandboxActivities', 'dispatch-all');
  assert.deepEqual(await handle.result(), [
    { name: 'prepareWorkspace', step: 'prepare' },
    { name: 'runAgent', step: 'run' },
    { name: 'verifyWorkspace', step: 'verify' },
    { name: 'snapshotWorkspace', step: 'snapshot' },
    null,
  ]);
});

test('cancelling the workflow stops the run in the sandbox', async () => {
  let started;
  let aborted = false;
  const running = new Promise(resolve => (started = resolve));
  behaviour = async (_name, _input, context) => {
    const beats = setInterval(() => context.heartbeat('running'), 500);
    started();
    try {
      await new Promise(resolve => context.cancellationSignal.addEventListener('abort', resolve, { once: true }));
      aborted = true;
      context.cancellationSignal.throwIfAborted();
    } finally {
      clearInterval(beats);
    }
  };
  const handle = await start('oneAgentRun', 'dispatch-cancel');
  await running;
  await handle.cancel();
  await assert.rejects(handle.result(), error => error.cause?.name === 'CancelledFailure');
  assert.equal(aborted, true);
});
