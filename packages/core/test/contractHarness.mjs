import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const { LlmProxy } = require('../dist/adapters/http/orchestratorHttpServer.js');
const { McpGateway } = require('../dist/adapters/mcp/gateway.js');
const {
  parseMcpGatewayConfig,
  loadMcpGatewayConfig,
  emptyMcpGatewayConfig,
} = require('../dist/adapters/mcp/config.js');
const {
  createMemoryOrchestratorStores,
  createPostgresOrchestratorStores,
  createOrchestratorStoresFromEnv,
} = require('../dist/infra/storeFactory.js');
const { PatchStore } = require('../dist/adapters/store-memory/filePatchStore.js');
const { readInput } = require('../dist/domain/contracts/input.js');
const { referenceRepoDirName: coreReferenceRepoDirName } = require('../dist/domain/shared/repoPath.js');
const {
  unpackWorkspaceSnapshot,
  packWorkspaceSnapshot,
} = require('../../sandbox-sts/dist/snapshot.js');
const { referenceRepoDirName: sandboxReferenceRepoDirName } = require('../../sandbox-sts/dist/refRepos.js');
const { createSandboxActivities } = require('../../sandbox-sts/dist/activities.js');
const { encryptTicket } = require('../dist/adapters/token-exchange/ticket.js');
const { TokenExchangeService } = require('../dist/adapters/token-exchange/tokenExchangeService.js');
const { NativeConnection, Worker } = require('@temporalio/worker');
const { Connection, Client } = require('@temporalio/client');
const { Pool } = require('pg');

// `paths.js` reads WORKSPACE_ROOT when it loads, so every module that uses it is loaded again.
const ROOT_DEPENDENT_MODULES = ['paths', 'workspace', 'refRepos', 'activities'].map(name =>
  require.resolve(`../../sandbox-sts/dist/${name}.js`),
);

function createSandboxActivitiesForRoot(root, deps = {}) {
  const prev = process.env.WORKSPACE_ROOT;
  const saved = ROOT_DEPENDENT_MODULES.map(path => [path, require.cache[path]]);
  process.env.WORKSPACE_ROOT = root;
  for (const path of ROOT_DEPENDENT_MODULES) delete require.cache[path];
  try {
    return require('../../sandbox-sts/dist/activities.js').createSandboxActivities(deps);
  } finally {
    if (prev === undefined) delete process.env.WORKSPACE_ROOT;
    else process.env.WORKSPACE_ROOT = prev;
    for (const [path, module] of saved) {
      if (module) require.cache[path] = module;
      else delete require.cache[path];
    }
  }
}

export {
  LlmProxy,
  McpGateway,
  parseMcpGatewayConfig,
  loadMcpGatewayConfig,
  emptyMcpGatewayConfig,
  createMemoryOrchestratorStores,
  createPostgresOrchestratorStores,
  createOrchestratorStoresFromEnv,
  PatchStore,
  readInput,
  coreReferenceRepoDirName,
  sandboxReferenceRepoDirName,
  unpackWorkspaceSnapshot,
  packWorkspaceSnapshot,
  createSandboxActivities,
  createSandboxActivitiesForRoot,
  encryptTicket,
  TokenExchangeService,
  NativeConnection,
  Worker,
  Connection,
  Client,
  Pool,
};
