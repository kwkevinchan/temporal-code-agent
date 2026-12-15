import { NativeConnection, Worker } from '@temporalio/worker';
import { ORCHESTRATOR_QUEUE, parseLlmConfig } from './config';
import { orchestratorActivities, type McpRuntime } from './orchestrator/activities';
import { bundle } from './orchestrator/git';
import {
  createGrantVerifierFromEnv,
  type GrantVerifierFromEnvOptions,
} from './orchestrator/grant';
import { deriveMcpPublicUrl, loadMcpGatewayConfig } from './orchestrator/mcp/config';
import { McpGateway } from './orchestrator/mcp/gateway';
import { runContextFromStore } from './orchestrator/mcp/runContext';
import { loadTokenExchangeConfig, TokenExchangeService } from './orchestrator/mcp/tokenExchange';
import { LlmProxy } from './orchestrator/proxy';
import { createOrchestratorStoresFromEnv } from './orchestrator/store';

export type StartOrchestratorOptions = {
  env?: NodeJS.ProcessEnv;
  /** Absolute path to the compiled Temporal workflows module. */
  workflowsPath?: string;
  /** Lazy loader for the GrantVerifier adapter when ASYNC_TASK_GRANT_SECRET is set. */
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

  // Fail before opening connections when the switch is on and a setting is missing or invalid.
  const tokenExchangeConfig = loadTokenExchangeConfig(env);

  const connection = await NativeConnection.connect({
    address: env.TEMPORAL_ADDRESS ?? 'localhost:7233',
  });
  const namespace = env.TEMPORAL_NAMESPACE ?? 'default';

  // The only process that sees the LLM key and the grant secret.
  const stores = await createOrchestratorStoresFromEnv(env);
  console.log(`Orchestrator store: ${stores.kind}`);
  const exchange = tokenExchangeConfig
    ? new TokenExchangeService({ config: tokenExchangeConfig, runs: stores.runs })
    : undefined;
  const llmPublicUrl = env.LLM_PUBLIC_URL ?? 'http://orchestrator:8080/v1';
  const loadedMcp = loadMcpGatewayConfig(env);
  let mcpGateway: McpGateway | undefined;
  let mcpRuntime: McpRuntime | undefined;
  if (loadedMcp) {
    for (const warning of loadedMcp.warnings) console.warn(warning);
    const publicMcpUrl = deriveMcpPublicUrl(llmPublicUrl, env.MCP_PUBLIC_URL);
    mcpGateway = new McpGateway({
      config: loadedMcp.config,
      runs: runContextFromStore(stores.runs, stores.mcpRuns),
      calls: stores.mcpCalls,
      env,
      runStore: stores.runs,
      exchange,
    });
    mcpRuntime = { config: loadedMcp.config, publicUrl: publicMcpUrl };
    const names = loadedMcp.config.upstreams.map(upstream => upstream.name);
    console.log(`MCP gateway enabled (${names.length ? names.join(', ') : 'no upstreams'})`);
  }
  const proxy = new LlmProxy({
    upstreamBaseUrl: llm.baseUrl,
    upstreamKey: llm.apiKey,
    model: llm.model,
    runKeyStore: stores.runKeys,
    bundle,
    savePatch: data => stores.patches.save(data),
    maxPatchBytes: stores.patches.maxBytes,
    mcp: mcpGateway,
  });
  const grantVerifier = await createGrantVerifierFromEnv(env, {
    jtiStore: stores.jtis,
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
      llmPublicUrl,
      grantVerifier,
      stores.patches,
      undefined,
      {
        describeTaskQueue: req => connection.workflowService.describeTaskQueue(req),
        namespace,
      },
      mcpRuntime,
      stores.runs,
      exchange,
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
