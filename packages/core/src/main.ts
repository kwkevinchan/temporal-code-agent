import { NativeConnection, Worker } from '@temporalio/worker';
import { ORCHESTRATOR_QUEUE, parseLlmConfig } from './config';
import { orchestratorActivities } from './orchestrator/activities';
import { bundle } from './orchestrator/git';
import {
  createGrantVerifierFromEnv,
  type GrantVerifier,
  type GrantVerifierFromEnvOptions,
} from './orchestrator/grant';
import { LlmProxy } from './orchestrator/proxy';
import { createOrchestratorStoresFromEnv } from './orchestrator/store';

export type StartOrchestratorOptions = {
  env?: NodeJS.ProcessEnv;
  /** Absolute path to the compiled Temporal workflows module. */
  workflowsPath?: string;
  /** Optional custom GrantVerifier or lazy adapter loader. */
  grantVerifier?: GrantVerifier;
  loadGrantVerifier?: GrantVerifierFromEnvOptions['loadVerifier'];
};

export async function startOrchestrator(options: StartOrchestratorOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  // Fail fast before opening connections when required LLM_* settings are missing.
  const llm = parseLlmConfig(env);

  const workflowsPath = options.workflowsPath ?? env.WORKFLOWS_PATH;
  if (!workflowsPath) {
    throw new Error('Missing workflowsPath: pass options.workflowsPath or set WORKFLOWS_PATH');
  }

  const connection = await NativeConnection.connect({
    address: env.TEMPORAL_ADDRESS ?? 'localhost:7233',
  });
  const namespace = env.TEMPORAL_NAMESPACE ?? 'default';

  // The only process that sees the LLM key and the grant secret.
  const stores = await createOrchestratorStoresFromEnv(env);
  console.log(`Orchestrator store: ${stores.kind}`);
  const proxy = new LlmProxy({
    upstreamBaseUrl: llm.baseUrl,
    upstreamKey: llm.apiKey,
    model: llm.model,
    runKeyStore: stores.runKeys,
    bundle,
    savePatch: data => stores.patches.save(data),
    maxPatchBytes: stores.patches.maxBytes,
  });
  const grantVerifier = await createGrantVerifierFromEnv(env, {
    jtiStore: stores.jtis,
    verifier: options.grantVerifier,
    loadVerifier: options.loadGrantVerifier,
  });
  const port = await proxy.listen(Number(env.PROXY_PORT ?? 8080));
  console.log(`LLM proxy on :${port}`);

  const worker = await Worker.create({
    connection,
    namespace,
    taskQueue: ORCHESTRATOR_QUEUE,
    workflowsPath,
    activities: orchestratorActivities(
      proxy,
      env.LLM_PUBLIC_URL ?? 'http://orchestrator:8080/v1',
      grantVerifier,
      stores.patches,
      undefined,
      {
        describeTaskQueue: req => connection.workflowService.describeTaskQueue(req),
        namespace,
      },
    ),
  });
  try {
    await worker.run();
  } finally {
    await proxy.close();
    await stores.close();
  }
}

if (require.main === module) {
  startOrchestrator().catch(error => {
    console.error(error);
    process.exit(1);
  });
}
