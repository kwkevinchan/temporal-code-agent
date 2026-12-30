import { readFile } from 'node:fs/promises';
import { parseSandboxShard } from '@temporal-code-agent/core/config';
import { createSandboxActivities } from './activities';
import { createDispatchClient } from './dispatchClient';
import { collectGarbage } from './gc';
import { ensureOpenCodeDbInitialized, openCodeEnv } from './opencodeSession';
import { runTaskLoop, type TaskLoopOptions } from './taskLoop';

export type StartSandboxWorkerOptions = {
  env?: NodeJS.ProcessEnv;
  /** Stops the worker. Without it, SIGTERM and SIGINT do. */
  signal?: AbortSignal;
  /** Replaces the activities, for tests. */
  activitiesFor?: TaskLoopOptions['activitiesFor'];
};

/** One agent at a time per sandbox; same-key tasks also queue on the flock. */
const TASK_SLOTS = 2;

async function readToken(file: string | undefined): Promise<string> {
  if (!file) throw new Error('SANDBOX_AUTH_TOKEN_FILE must name the file with the token of this shard');
  const token = (await readFile(file, 'utf8')).trim();
  if (!token) throw new Error(`SANDBOX_AUTH_TOKEN_FILE is empty: ${file}`);
  return token;
}

function processStopSignal(): AbortSignal {
  const stop = new AbortController();
  for (const name of ['SIGTERM', 'SIGINT'] as const) process.once(name, () => stop.abort());
  return stop.signal;
}

export async function startSandboxWorker(options: StartSandboxWorkerOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  const shard = parseSandboxShard(env.SANDBOX_SHARD);
  const client = createDispatchClient({
    orchestratorUrl: env.ORCHESTRATOR_URL || 'http://orchestrator:8080',
    shard,
    token: await readToken(env.SANDBOX_AUTH_TOKEN_FILE),
  });

  if ((env.AGENT_RUNNER ?? 'opencode') === 'opencode') {
    await ensureOpenCodeDbInitialized({ env: { ...openCodeEnv(), ...env } });
  }

  await collectGarbage().then(removed => removed.length && console.log('removed idle workspaces', removed));
  const gcTimer = setInterval(() => collectGarbage().catch(console.error), 3600_000);
  gcTimer.unref();

  console.log(`Sandbox shard ${shard} waits for tasks`);
  await runTaskLoop({
    client,
    signal: options.signal ?? processStopSignal(),
    slots: TASK_SLOTS,
    activitiesFor:
      options.activitiesFor ?? (context => createSandboxActivities({ getContext: () => context })),
  });
  clearInterval(gcTimer);
}

if (require.main === module) {
  startSandboxWorker().catch(error => {
    console.error(error);
    process.exit(1);
  });
}
