// TODO(refactor): migrate remaining activities in Commits 3-8
import type {
  OrchestratorActivities,
  RepoAuditStores,
} from '../usecases/ports/orchestratorActivities';
import { createDefaultGrantVerifier } from '../adapters/grant/grantEnv';
import { createRunKeyActivities, createVerifyGrantActivity } from '../adapters/temporal-activities/grantAndKey';
import type { GrantVerifier } from '../usecases/ports/grantVerifier';
import type { SandboxDiscoveryOptions } from '../adapters/temporal-client/discovery';
import { createHumanAndApprovalActivities } from '../adapters/temporal-activities/humanAndApproval';
import { createWorkspaceActivities } from '../adapters/temporal-activities/workspace';
import type { McpRuntime } from '../adapters/mcp/config';
import type { TokenExchangeService } from '../adapters/token-exchange/tokenExchangeService';
import type { LlmProxy } from '../adapters/http/orchestratorHttpServer';
import type { pushPatch } from '../adapters/git-cli/gitCli';
import { createGitAndMemoryActivities } from '../adapters/temporal-activities/gitAndMemory';
import { PatchStore } from '../adapters/store-memory/filePatchStore';
import { MemoryWorkspaceStore } from '../adapters/store-memory/memoryStores';
import type { PatchStoreBackend, RunStore } from '../domain/ledger/ports';
import { WorkspaceService } from '../adapters/env-config/workspaceEntry';
import {
  createDelegationActivities,
  INTERNAL_CHILD_GRANT_PREFIX,
  type DelegationActivitiesDeps,
} from '../adapters/temporal-activities/delegation';

export type * from '../usecases/ports/orchestratorActivities';

export function orchestratorActivities(
  proxy: LlmProxy | undefined,
  publicUrl: string,
  grantVerifier: GrantVerifier = createDefaultGrantVerifier(),
  patchStore: PatchStoreBackend = new PatchStore(),
  pushImpl: typeof pushPatch | undefined = undefined,
  discoveryOptions: SandboxDiscoveryOptions = {},
  mcp?: McpRuntime,
  runStore?: RunStore,
  exchange?: TokenExchangeService,
  audit?: RepoAuditStores,
  workspaceService?: WorkspaceService,
  delegationDeps?: DelegationActivitiesDeps,
): OrchestratorActivities {
  const workspaces =
    workspaceService ??
    new WorkspaceService({
      workspaces: new MemoryWorkspaceStore(),
      patches: patchStore,
    });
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
