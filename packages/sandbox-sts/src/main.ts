import { NativeConnection, Worker } from '@temporalio/worker';
import { parseSandboxShard, SANDBOX_QUEUE_PREFIX } from '@temporal-code-agent/core/config';
import * as sandboxActivities from './activities';
import { collectGarbage } from './gc';
import { ensureOpenCodeDbInitialized, openCodeEnv } from './opencodeSession';

export type StartSandboxWorkerOptions = {
  env?: NodeJS.ProcessEnv;
};

export async function startSandboxWorker(options: StartSandboxWorkerOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  const connection = await NativeConnection.connect({
    address: env.TEMPORAL_ADDRESS ?? 'localhost:7233',
  });
  const namespace = env.TEMPORAL_NAMESPACE ?? 'default';
  const shard = parseSandboxShard(env.SANDBOX_SHARD);

  if ((env.AGENT_RUNNER ?? 'opencode') === 'opencode') {
    await ensureOpenCodeDbInitialized({ env: { ...openCodeEnv(), ...env } });
  }

  await collectGarbage().then(removed => removed.length && console.log('removed idle workspaces', removed));
  const gcTimer = setInterval(() => collectGarbage().catch(console.error), 3600_000);
  gcTimer.unref();

  const worker = await Worker.create({
    connection,
    namespace,
    taskQueue: `${SANDBOX_QUEUE_PREFIX}${shard}`,
    activities: sandboxActivities,
    // One agent at a time per sandbox; same-key tasks also queue on the flock.
    maxConcurrentActivityTaskExecutions: 2,
  });
  await worker.run();
}

if (require.main === module) {
  startSandboxWorker().catch(error => {
    console.error(error);
    process.exit(1);
  });
}
