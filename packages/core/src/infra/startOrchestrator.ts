import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { parseLlmConfig } from '../adapters/env-config/configEntry';
import { orchestratorBaseUrl } from '../adapters/env-config/parse';
import { repoAccessEnabled } from '../adapters/env-config/repoAllowlistEnv';
import { parseSandboxAuthSecret } from '../adapters/env-config/sandboxAuth';
import { parseWorkspaceConfig, WorkspaceError, WorkspaceService } from '../adapters/env-config/workspaceEntry';
import { bundle } from '../adapters/git-cli/gitCli';
import { createGrantVerifierFromEnv, type GrantVerifierFromEnvOptions } from '../adapters/grant/grantEnv';
import { LlmProxy, type ProxyOptions } from '../adapters/http/orchestratorHttpServer';
import { createLlmAuthProvider } from '../adapters/llm-client/llmAuth';
import {
  deriveMcpPublicUrl,
  emptyMcpGatewayConfig,
  loadMcpGatewayConfig,
  type McpRuntime,
} from '../adapters/mcp/config';
import { McpGateway } from '../adapters/mcp/gateway';
import { runContextFromStore } from '../adapters/mcp/runContext';
import {
  authorizeBundleBaseCommit,
  authorizeBundleDownload,
  listGrantedBundleRepos,
  recordBundleDownload,
} from '../adapters/repo-access/repoAccess';
import { SandboxDispatcher } from '../adapters/sandbox-dispatch/sandboxDispatcher';
import { orchestratorActivities } from '../adapters/temporal-activities';
import {
  createDelegationAddStepHandler,
  createTemporalQuotaClient,
  parseDelegationConfig,
} from '../adapters/temporal-activities/delegation';
import {
  loadCoreTokenExchangeConfig,
  TokenExchangeService,
  type TokenExchangeAdapter,
  type TokenExchangeConfig,
} from '../adapters/token-exchange/tokenExchangeService';
import type { OrchestratorStores, RunStore } from '../domain/ledger/ports';
import { ORCHESTRATOR_QUEUE } from '../domain/shared/constants';
import { createOrchestratorStoresFromEnv } from './storeFactory';

type LoadedTokenExchange = { config: TokenExchangeConfig; adapter: TokenExchangeAdapter };

export type StartOrchestratorOptions = {
  env?: NodeJS.ProcessEnv;
  /** Absolute path to the compiled Temporal workflows module. */
  workflowsPath?: string;
  /** Lazy loader for the GrantVerifier adapter when ASYNC_TASK_GRANT_SECRET is set. */
  loadGrantVerifier?: GrantVerifierFromEnvOptions['loadVerifier'];
  /** Lazy loader for the TokenExchangeAdapter when TOKEN_EXCHANGE_ENABLED=true. */
  loadTokenExchangeAdapter?: (env: NodeJS.ProcessEnv) => Promise<LoadedTokenExchange | undefined>;
};

export async function startOrchestrator(options: StartOrchestratorOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  // Fail before opening connections when a required setting is missing or invalid.
  const llm = parseLlmConfig(env);
  const delegationConfig = parseDelegationConfig(env);
  const sandboxSecret = parseSandboxAuthSecret(env.SANDBOX_AUTH_SECRET);
  const workflowsPath = options.workflowsPath ?? env.WORKFLOWS_PATH;
  if (!workflowsPath) {
    throw new Error('Missing workflowsPath: pass options.workflowsPath or set WORKFLOWS_PATH');
  }
  const loadedExchange = await loadTokenExchange(env, options.loadTokenExchangeAdapter);

  const address = env.TEMPORAL_ADDRESS ?? 'localhost:7233';
  const namespace = env.TEMPORAL_NAMESPACE ?? 'default';
  const connection = await NativeConnection.connect({ address });
  const clientConnection = await Connection.connect({ address });
  const quotaClient = createTemporalQuotaClient(new Client({ connection: clientConnection, namespace }));

  // The only process that sees the LLM key and the grant secret.
  const stores = await createOrchestratorStoresFromEnv(env);
  console.log(`Orchestrator store: ${stores.kind}`);
  const exchange = loadedExchange && new TokenExchangeService({ ...loadedExchange, runs: stores.runs });
  const llmPublicUrl = env.LLM_PUBLIC_URL ?? 'http://orchestrator:8080/v1';
  const repoOn = repoAccessEnabled(env);
  const delegationAddStep = createDelegationAddStepHandler({ runStore: stores.runs, quotaClient });
  const mcp = createMcp({ env, stores, exchange, delegationAddStep, llmPublicUrl, repoOn });
  const upstreamAuth = createLlmAuthProvider(llm);
  // Sandboxes get their activity tasks through the proxy port, not from Temporal.
  const sandboxDispatch = new SandboxDispatcher({
    connection: clientConnection,
    namespace,
    secret: sandboxSecret,
    maxShards: Number(env.SANDBOX_MAX_SHARDS) || undefined,
  });
  const workspaceService = new WorkspaceService({
    workspaces: stores.workspaces,
    patches: stores.patches,
    config: parseWorkspaceConfig(env),
  });
  const proxy = new LlmProxy({
    upstreamBaseUrl: llm.baseUrl,
    upstreamAuth,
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
    workspaceSnapshots: workspaceRoutes(workspaceService, stores.runs),
    mcp: mcp?.gateway,
    delegationAddStep,
    sandboxDispatch,
    ...(repoOn ? { repoAccess: repoAccessRoutes(stores, orchestratorBaseUrl(llmPublicUrl)) } : {}),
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
      mcp?.runtime,
      stores.runs,
      exchange,
      { grants: stores.repoGrants, downloads: stores.bundleDownloads },
      workspaceService,
      { mcpCalls: stores.mcpCalls, quotaClient, jtiStore: stores.jtis, config: delegationConfig, env },
    ),
  });
  try {
    await worker.run();
  } finally {
    sandboxDispatch.close();
    await proxy.close();
    await stores.close();
    await clientConnection.close();
  }
}

async function loadTokenExchange(
  env: NodeJS.ProcessEnv,
  loadAdapter: StartOrchestratorOptions['loadTokenExchangeAdapter'],
): Promise<LoadedTokenExchange | undefined> {
  if (!loadCoreTokenExchangeConfig(env)) return undefined;
  if (!loadAdapter) {
    throw new Error(
      'TOKEN_EXCHANGE_ENABLED=true, but no TokenExchangeAdapter loader was configured. ' +
        'Install @temporal-code-agent/auth-keycloak or pass loadTokenExchangeAdapter.',
    );
  }
  const loaded = await loadAdapter(env);
  if (!loaded) throw new Error('TOKEN_EXCHANGE_ENABLED=true, but loadTokenExchangeAdapter returned undefined');
  return loaded;
}

/** The gateway also serves the repository tools, so it runs without upstreams when only those are on. */
function createMcp(deps: {
  env: NodeJS.ProcessEnv;
  stores: OrchestratorStores;
  exchange: TokenExchangeService | undefined;
  delegationAddStep: ReturnType<typeof createDelegationAddStepHandler>;
  llmPublicUrl: string;
  repoOn: boolean;
}): { gateway: McpGateway; runtime: McpRuntime } | undefined {
  const { delegationAddStep, env, exchange, llmPublicUrl, repoOn, stores } = deps;
  const loaded = loadMcpGatewayConfig(env);
  if (!loaded && !repoOn) return undefined;
  for (const warning of loaded?.warnings ?? []) console.warn(warning);
  const config = loaded?.config ?? emptyMcpGatewayConfig();
  const publicUrl = deriveMcpPublicUrl(llmPublicUrl, env.MCP_PUBLIC_URL);
  const gateway = new McpGateway({
    config,
    runs: runContextFromStore(stores.runs, stores.mcpRuns),
    calls: stores.mcpCalls,
    env,
    runStore: stores.runs,
    exchange,
    repoGrants: stores.repoGrants,
    delegationAddStep,
  });
  const names = config.upstreams.map(upstream => upstream.name);
  console.log(`MCP gateway enabled (${names.length ? names.join(', ') : 'no upstreams'})`);
  return { gateway, runtime: { config, publicUrl } };
}

/** Workspace routes only know the run, so each one looks up the verified owner first. */
function workspaceRoutes(workspaces: WorkspaceService, runs: RunStore): ProxyOptions['workspaceSnapshots'] {
  async function ownerOf(runId: string): Promise<string> {
    const run = await runs.find(runId, { includeExpired: true });
    if (!run?.verified || !run.initiator) {
      throw new WorkspaceError('workspace_not_found', 'verified workspace owner not found for run');
    }
    return run.initiator;
  }
  return {
    maxBytes: workspaces.config.maxSnapshotBytes,
    save: async ({ runId, workspaceId, leaseId, data }) => {
      const owner = await ownerOf(runId);
      const { workspace } = await workspaces.verifyLease({ workspaceId, owner, leaseId });
      return workspaces.storeSnapshotBlob(data, Math.max(1_000, workspace.hardExpiresAt - Date.now()));
    },
    readLatest: async ({ runId, workspaceId }) => {
      const latest = await workspaces.readLatestSnapshot(workspaceId, await ownerOf(runId));
      return latest?.archive;
    },
    heartbeat: async ({ runId, workspaceId, leaseId }) =>
      workspaces.keepLeaseAlive({ workspaceId, owner: await ownerOf(runId), leaseId }),
  };
}

function repoAccessRoutes(
  { bundleDownloads, runs }: OrchestratorStores,
  bundleBase: string,
): ProxyOptions['repoAccess'] {
  return {
    authorizeBundle: (runId, repo, branch) => authorizeBundleDownload(runs, runId, repo, branch),
    recordDownload: (runId, repo, branch) => recordBundleDownload(bundleDownloads, runs, runId, repo, branch),
    listRepos: runId => listGrantedBundleRepos(runs, bundleBase, runId),
  };
}

if (require.main === module) {
  startOrchestrator().catch(error => {
    console.error(error);
    process.exit(1);
  });
}
