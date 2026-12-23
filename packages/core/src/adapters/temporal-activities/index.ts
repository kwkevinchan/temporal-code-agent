import type { OrchestratorActivities, RepoAuditStores } from '../../usecases/ports/orchestratorActivities';
import { createDefaultGrantVerifier } from '../grant/grantEnv';
import { createRunKeyActivities, createVerifyGrantActivity } from './grantAndKey';
import type { GrantVerifier } from '../../usecases/ports/grantVerifier';
import type { SandboxDiscoveryOptions } from '../temporal-client/discovery';
import { createHumanAndApprovalActivities } from './humanAndApproval';
import { createWorkspaceActivities } from './workspace';
import type { McpRuntime } from '../mcp/config';
import type { TokenExchangeService } from '../token-exchange/tokenExchangeService';
import type { LlmProxy } from '../http/orchestratorHttpServer';
import type { pushPatch } from '../git-cli/gitCli';
import { createGitAndMemoryActivities } from './gitAndMemory';
import { PatchStore } from '../store-memory/filePatchStore';
import { MemoryWorkspaceStore } from '../store-memory/memoryStores';
import type { PatchStoreBackend, RunStore } from '../../domain/ledger/ports';
import { WorkspaceService } from '../env-config/workspaceEntry';
import {
  createDelegationActivities,
  INTERNAL_CHILD_GRANT_PREFIX,
  type DelegationActivitiesDeps,
} from './delegation';

export type * from '../../usecases/ports/orchestratorActivities';

export function orchestratorActivities(
  proxy: LlmProxy | undefined,
  publicUrl: string,
  grantVerifier: GrantVerifier = createDefaultGrantVerifier(),
  patchStore: PatchStoreBackend = new PatchStore(),
  pushImpl?: typeof pushPatch,
  discoveryOptions: SandboxDiscoveryOptions = {},
  mcp?: McpRuntime,
  runStore?: RunStore,
  exchange?: TokenExchangeService,
  audit?: RepoAuditStores,
  workspaceService?: WorkspaceService,
  delegationDeps?: DelegationActivitiesDeps,
): OrchestratorActivities {
  const workspaces =
    workspaceService ?? new WorkspaceService({ workspaces: new MemoryWorkspaceStore(), patches: patchStore });
  const { _verifyInternalChildGrant, ...delegation } = createDelegationActivities({
    runStore,
    exchange,
    mcpConfig: mcp?.config,
    ...delegationDeps,
  });
  return {
    ...delegation,
    ...createGitAndMemoryActivities({
      publicUrl,
      patchStore,
      pushImpl,
      runStore,
      llmAuth: proxy?.upstreamAuthProvider,
    }),
    ...createWorkspaceActivities(workspaces, publicUrl, discoveryOptions),
    verifyGrant: createVerifyGrantActivity({
      grantVerifier,
      internalChildGrantPrefix: INTERNAL_CHILD_GRANT_PREFIX,
      verifyInternalChildGrant: _verifyInternalChildGrant,
      env: delegationDeps?.env,
    }),
    ...createRunKeyActivities({
      proxy,
      publicUrl,
      mcp,
      runStore,
      repoGrants: audit?.grants,
      exchange,
      mcpCalls: delegationDeps?.mcpCalls,
    }),
    ...createHumanAndApprovalActivities({ exchange, mcp, runStore, repoGrants: audit?.grants }),
  };
}
