import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { ORCHESTRATOR_QUEUE } from './domain/shared/constants';
import { parseLlmConfig } from './adapters/env-config/configEntry';
import { orchestratorActivities } from './orchestrator/activities';
import {
  createDelegationAddStepHandler,
  createTemporalQuotaClient,
  parseDelegationConfig,
} from './adapters/temporal-activities/delegation';
import { bundle } from './adapters/git-cli/gitCli';
import {
  createGrantVerifierFromEnv,
  type GrantVerifierFromEnvOptions,
} from './adapters/grant/grantEnv';
import { deriveMcpPublicUrl, emptyMcpGatewayConfig, loadMcpGatewayConfig, type McpRuntime } from './adapters/mcp/config';
import { McpGateway } from './adapters/mcp/gateway';
import { runContextFromStore } from './adapters/mcp/runContext';
import {
  loadCoreTokenExchangeConfig,
  TokenExchangeService,
  type TokenExchangeAdapter,
  type TokenExchangeConfig,
} from './adapters/token-exchange/tokenExchangeService';
import { createLlmAuthProvider } from './adapters/llm-client/llmAuth';
import { LlmProxy } from './adapters/http/orchestratorHttpServer';
import {
  authorizeBundleBaseCommit,
  authorizeBundleDownload,
  listGrantedBundleRepos,
  recordBundleDownload,
} from './adapters/repo-access/repoAccess';
import { repoAccessEnabled } from './adapters/env-config/repoAllowlistEnv';
import { createOrchestratorStoresFromEnv } from './infra/storeFactory';
import { parseWorkspaceConfig, WorkspaceError, WorkspaceService } from './adapters/env-config/workspaceEntry';

export type StartOrchestratorOptions = {
  env?: NodeJS.ProcessEnv;
  /** Absolute path to the compiled Temporal workflows module. */
  workflowsPath?: string;
  /** Lazy loader for the GrantVerifier adapter when ASYNC_TASK_GRANT_SECRET is set. */
  loadGrantVerifier?: GrantVerifierFromEnvOptions['loadVerifier'];
  /** Lazy loader for the TokenExchangeAdapter when TOKEN_EXCHANGE_ENABLED=true. */
  loadTokenExchangeAdapter?: (
    env: NodeJS.ProcessEnv,
  ) => Promise<{ config: TokenExchangeConfig; adapter: TokenExchangeAdapter } | undefined>;
};

export async function startOrchestrator(options: StartOrchestratorOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  // Fail fast before opening connections when required LLM_* settings are missing.
  const llm = parseLlmConfig(env);
  const delegationConfig = parseDelegationConfig(env);

  const workflowsPath = options.workflowsPath ?? env.WORKFLOWS_PATH;
  if (!workflowsPath) {
    throw new Error('Missing workflowsPath: pass options.workflowsPath or set WORKFLOWS_PATH');
  }

  // Fail before opening connections when the switch is on and a setting is missing or invalid.
  const coreExchangeConfig = loadCoreTokenExchangeConfig(env);
  let loadedExchange:
    | { config: TokenExchangeConfig; adapter: TokenExchangeAdapter }
    | undefined;
  if (coreExchangeConfig) {
    if (!options.loadTokenExchangeAdapter) {
      throw new Error(
        'TOKEN_EXCHANGE_ENABLED=true, but no TokenExchangeAdapter loader was configured. ' +
          'Install @temporal-code-agent/auth-keycloak or pass loadTokenExchangeAdapter.',
      );
    }
    loadedExchange = await options.loadTokenExchangeAdapter(env);
    if (!loadedExchange) {
      throw new Error('TOKEN_EXCHANGE_ENABLED=true, but loadTokenExchangeAdapter returned undefined');
    }
  }

  const address = env.TEMPORAL_ADDRESS ?? 'localhost:7233';
  const connection = await NativeConnection.connect({ address });
  const namespace = env.TEMPORAL_NAMESPACE ?? 'default';
  const clientConnection = await Connection.connect({ address });
  const temporalClient = new Client({ connection: clientConnection, namespace });
  const quotaClient = createTemporalQuotaClient(temporalClient);

  // The only process that sees the LLM key and the grant secret.
  const stores = await createOrchestratorStoresFromEnv(env);
  console.log(`Orchestrator store: ${stores.kind}`);
  const exchange = loadedExchange
    ? new TokenExchangeService({
        config: loadedExchange.config,
        adapter: loadedExchange.adapter,
        runs: stores.runs,
      })
    : undefined;
  const llmPublicUrl = env.LLM_PUBLIC_URL ?? 'http://orchestrator:8080/v1';
  const repoOn = repoAccessEnabled(env);
  const loadedMcp = loadMcpGatewayConfig(env);
  const delegationAddStep = createDelegationAddStepHandler({
    runStore: stores.runs,
    quotaClient,
  });
  let mcpGateway: McpGateway | undefined;
  let mcpRuntime: McpRuntime | undefined;
  if (loadedMcp || repoOn) {
    if (loadedMcp) {
      for (const warning of loadedMcp.warnings) console.warn(warning);
    }
    const mcpConfig = loadedMcp?.config ?? emptyMcpGatewayConfig();
    const publicMcpUrl = deriveMcpPublicUrl(llmPublicUrl, env.MCP_PUBLIC_URL);
    mcpGateway = new McpGateway({
      config: mcpConfig,
      runs: runContextFromStore(stores.runs, stores.mcpRuns),
      calls: stores.mcpCalls,
      env,
      runStore: stores.runs,
      exchange,
      repoGrants: stores.repoGrants,
      delegationAddStep,
    });
    mcpRuntime = { config: mcpConfig, publicUrl: publicMcpUrl };
    const names = mcpConfig.upstreams.map(upstream => upstream.name);
    console.log(`MCP gateway enabled (${names.length ? names.join(', ') : 'no upstreams'})`);
  }
  const bundleBase = llmPublicUrl.replace(/\/v1\/?$/, '');
  const llmAuth = createLlmAuthProvider(llm);
  const workspaceConfig = parseWorkspaceConfig(env);
  const workspaceService = new WorkspaceService({
    workspaces: stores.workspaces,
    patches: stores.patches,
    config: workspaceConfig,
  });
  const resolveRunOwner = async (runId: string): Promise<string> => {
    const run = await stores.runs.find(runId, { includeExpired: true });
    if (!run || !run.verified || !run.initiator) {
      throw new WorkspaceError('workspace_not_found', 'verified workspace owner not found for run');
    }
    return run.initiator;
  };
  const proxy = new LlmProxy({
    upstreamBaseUrl: llm.baseUrl,
    upstreamAuth: llmAuth,
    model: llm.model,
    runKeyStore: stores.runKeys,
    bundle: (repo, branch, baseCommit) =>
      bundle(repo, branch, {
        ...(repoOn ? { skipReadableCheck: true } : {}),
        ...(baseCommit ? { baseCommit } : {}),
      }),
    authorizeBundleBaseCommit: (runId, repo, branch, baseCommit) =>
      authorizeBundleBaseCommit(stores.runs, runId, repo, branch, baseCommit),
    savePatch: data => stores.patches.save(data),
    maxPatchBytes: stores.patches.maxBytes,
    workspaceSnapshots: {
      maxBytes: workspaceConfig.maxSnapshotBytes,
      save: async ({ runId, workspaceId, leaseId, data }) => {
        const owner = await resolveRunOwner(runId);
        const { workspace } = await workspaceService.verifyLease({ workspaceId, owner, leaseId });
        const ttlMs = Math.max(1_000, workspace.hardExpiresAt - Date.now());
        return workspaceService.storeSnapshotBlob(data, ttlMs);
      },
      readLatest: async ({ runId, workspaceId }) => {
        const owner = await resolveRunOwner(runId);
        const latest = await workspaceService.readLatestSnapshot(workspaceId, owner);
        return latest?.archive;
      },
      heartbeat: async ({ runId, workspaceId, leaseId }) => {
        const owner = await resolveRunOwner(runId);
        return workspaceService.heartbeatLease({ workspaceId, owner, leaseId });
      },
    },
    mcp: mcpGateway,
    delegationAddStep,
    ...(repoOn
      ? {
          repoAccess: {
            authorizeBundle: (runId: string, repo: string, branch: string) =>
              authorizeBundleDownload(stores.runs, runId, repo, branch),
            recordDownload: (runId: string, repo: string, branch: string) =>
              recordBundleDownload(stores.bundleDownloads, stores.runs, runId, repo, branch),
            listRepos: (runId: string) => listGrantedBundleRepos(stores.runs, bundleBase, runId),
          },
        }
      : {}),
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
      { grants: stores.repoGrants, downloads: stores.bundleDownloads },
      workspaceService,
      {
        runStore: stores.runs,
        exchange,
        mcpCalls: stores.mcpCalls,
        mcpConfig: mcpRuntime?.config,
        quotaClient,
        jtiStore: stores.jtis,
        config: delegationConfig,
        env,
      },
    ),
  });
  try {
    await worker.run();
  } finally {
    await proxy.close();
    await stores.close();
    await clientConnection.close();
  }
}

if (require.main === module) {
  startOrchestrator().catch(error => {
    console.error(error);
    process.exit(1);
  });
}
