import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const { LlmProxy } = require('../dist/orchestrator/proxy.js');
const { McpGateway } = require('../dist/orchestrator/mcp/gateway.js');
const {
  parseMcpGatewayConfig,
  loadMcpGatewayConfig,
  emptyMcpGatewayConfig,
} = require('../dist/orchestrator/mcp/config.js');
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
const { referenceRepoDirName: sandboxReferenceRepoDirName } = require('../../sandbox-sts/dist/workspace.js');
const { createSandboxActivities } = require('../../sandbox-sts/dist/activities.js');
const { encryptTicket } = require('../dist/orchestrator/mcp/ticket.js');
const { TokenExchangeService } = require('../dist/orchestrator/mcp/tokenExchange.js');
const { NativeConnection, Worker } = require('@temporalio/worker');
const { Connection, Client } = require('@temporalio/client');
const { Pool } = require('pg');

function createSandboxActivitiesForRoot(root, deps = {}) {
  const prev = process.env.WORKSPACE_ROOT;
  const wsPath = require.resolve('../../sandbox-sts/dist/workspace.js');
  const actPath = require.resolve('../../sandbox-sts/dist/activities.js');
  const savedWs = require.cache[wsPath];
  const savedAct = require.cache[actPath];
  process.env.WORKSPACE_ROOT = root;
  delete require.cache[wsPath];
  delete require.cache[actPath];
  try {
    const mod = require(actPath);
    return mod.createSandboxActivities(deps);
  } finally {
    if (prev === undefined) delete process.env.WORKSPACE_ROOT;
    else process.env.WORKSPACE_ROOT = prev;
    if (savedWs) require.cache[wsPath] = savedWs;
    else delete require.cache[wsPath];
    if (savedAct) require.cache[actPath] = savedAct;
    else delete require.cache[actPath];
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
