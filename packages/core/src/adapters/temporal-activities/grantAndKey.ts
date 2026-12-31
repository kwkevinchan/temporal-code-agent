import { ApplicationFailure } from '@temporalio/activity';
import type { McpCallLogStore, RepoGrantStore, RunStore } from '../../domain/ledger/ports';
import { readTokenDetail } from '../../domain/shared/tokenDetail';
import type { GrantVerifier, VerifiedGrant, VerifyGrantInput } from '../../usecases/ports/grantVerifier';
import type { IssueRunKeyArgs, OrchestratorActivities, VerifyGrantSettings } from '../../usecases/ports/orchestratorActivities';
import { parseUpsertSearchAttributes } from '../env-config/configEntry';
import { parseCodeAgentMaxTokensPerAttempt, parseDelegationCeilings } from '../env-config/delegationEnv';
import { repoAccessEnabled } from '../env-config/repoAllowlistEnv';
import type { LlmProxy } from '../http/orchestratorHttpServer';
import { resolveRunUpstreams, servableUpstreams, type McpRuntime } from '../mcp/config';
import { resolveTrigger } from '../mcp/runContext';
import { ensureRunRepoList } from '../repo-access/repoAccess';
import type { TokenExchangeService } from '../token-exchange/tokenExchangeService';

export type VerifyGrantActivityDeps = {
  grantVerifier: GrantVerifier;
  internalChildGrantPrefix: string;
  verifyInternalChildGrant: (args: VerifyGrantInput) => Promise<VerifiedGrant>;
  env?: NodeJS.ProcessEnv;
};

/**
 * Creates the `verifyGrant` Temporal activity handler, routing internal child
 * workflow grants to `verifyInternalChildGrant` and propagating
 * `UPSERT_SEARCH_ATTRIBUTES=false` when disabled.
 */
export function createVerifyGrantActivity(deps: VerifyGrantActivityDeps) {
  const env = deps.env ?? process.env;
  const delegationCeilings = parseDelegationCeilings(env);
  const codeAgentMaxTokensPerAttempt = parseCodeAgentMaxTokensPerAttempt(env);
  return async function verifyGrant(
    args: VerifyGrantInput,
  ): Promise<VerifiedGrant & VerifyGrantSettings> {
    const result =
      typeof args.grant === 'string' && args.grant.startsWith(deps.internalChildGrantPrefix)
        ? await deps.verifyInternalChildGrant(args)
        : await deps.grantVerifier.verify(args);
    // Optional field on the activity result; the GrantVerifier contract is unchanged.
    // Omit when on (the default) so existing histories keep matching. Workflow code
    // cannot catch a failed upsert of an unregistered attribute, so operators turn
    // this off with UPSERT_SEARCH_ATTRIBUTES=false.
    const upsert = parseUpsertSearchAttributes(env.UPSERT_SEARCH_ATTRIBUTES);
    if (upsert && !delegationCeilings && codeAgentMaxTokensPerAttempt === undefined) return result;
    return {
      ...result,
      ...(upsert ? {} : { upsertSearchAttributes: false }),
      ...(delegationCeilings ? { delegationCeilings } : {}),
      ...(codeAgentMaxTokensPerAttempt !== undefined ? { codeAgentMaxTokensPerAttempt } : {}),
    };
  };
}

export type RunKeyActivityDeps = {
  proxy?: LlmProxy;
  publicUrl: string;
  mcp?: McpRuntime;
  runStore?: RunStore;
  repoGrants?: RepoGrantStore;
  exchange?: TokenExchangeService;
  mcpCalls?: McpCallLogStore;
};

/** Run settings the MCP gateway reads from the run row. */
function gatewaySettings({ maxToolCalls, delegationWorkflowId, delegationAllowedTargets }: IssueRunKeyArgs) {
  const hasCallLimit = typeof maxToolCalls === 'number' && Number.isInteger(maxToolCalls) && maxToolCalls > 0;
  const parentWorkflowId = delegationWorkflowId?.trim();
  return {
    ...(hasCallLimit ? { runMaxCalls: maxToolCalls } : {}),
    ...(parentWorkflowId ? { delegationWorkflowId: parentWorkflowId } : {}),
    ...(delegationAllowedTargets !== undefined ? { delegationAllowedTargets } : {}),
  };
}

/** What the sandbox may use for one run: a key for the proxy, never the LLM key. */
export function createRunKeyActivities({
  proxy,
  publicUrl,
  mcp,
  runStore,
  repoGrants,
  exchange,
  mcpCalls,
}: RunKeyActivityDeps): Pick<OrchestratorActivities, 'issueRunKey' | 'revokeRunKey'> {
  /** Records the run and its settings. Returns whether the sandbox gets the MCP URL. */
  async function registerRun(runs: RunStore, args: IssueRunKeyArgs, grant: NonNullable<IssueRunKeyArgs['mcp']>) {
    const { runId } = args;
    const ttlMs = args.ttlSeconds * 1000;
    const verified = grant.verified === true;
    // Only a verified grant names the initiator. Anything else is caller-supplied and dropped.
    const initiator = (verified && grant.requestedBy?.trim()) || null;
    const stored = await runs.register({
      runId,
      trigger: resolveTrigger(),
      initiator,
      verified,
      upstreams: mcp ? resolveRunUpstreams(mcp.config, verified) : [],
      maxTokens: args.maxTokens,
      ttlMs,
    });
    await runs.extendExpiry(runId, ttlMs);
    await runs.setWaiting(runId, null);
    const settings = gatewaySettings(args);
    if (Object.keys(settings).length > 0) {
      await runs.lockRun(runId, async record => ({
        result: undefined,
        ...(record ? { update: { extra: { ...record.extra, ...settings } } } : {}),
      }));
    }
    const repoAccess = repoAccessEnabled();
    if (repoAccess && args.repo && args.branch) {
      await ensureRunRepoList(runs, repoGrants, { runId, repo: args.repo, branch: args.branch });
    }
    // The built-in tools are served even when no upstream is configured.
    const hasBuiltInTool = repoAccess || settings.delegationWorkflowId !== undefined;
    return mcp !== undefined && (hasBuiltInTool || servableUpstreams(mcp.config, stored.upstreams).length > 0);
  }

  return {
    async issueRunKey(args) {
      if (!proxy) throw ApplicationFailure.nonRetryable('No LLM key is configured on the orchestrator', 'NoLlmKey');
      const existing = await runStore?.find(args.runId, { includeExpired: true });
      const remaining = existing ? Math.max(0, existing.maxTokens - existing.usedTokens) : args.maxTokens;
      const key = await proxy.issue(args.runId, args.ttlSeconds * 1000, Math.min(args.maxTokens, remaining));
      const servesMcp = runStore && args.mcp ? await registerRun(runStore, args, args.mcp) : false;
      return { key, baseUrl: publicUrl, ...(servesMcp && mcp ? { mcpUrl: mcp.publicUrl } : {}) };
    },
    async revokeRunKey({ runId, extendTtlSeconds, waiting }) {
      const revoked = await proxy?.revoke(runId);
      const toolCalls = mcpCalls ? (await mcpCalls.usage(runId)).calls : 0;
      const toolMeta = toolCalls > 0 ? { toolCalls } : {};
      if (!runStore) return { usedTokens: revoked?.used ?? 0, ...toolMeta, ...readTokenDetail(revoked) };
      // When the key row is gone (swept after its TTL, which can happen during a long
      // wait), its usage was already added to the run total when it was revoked
      // before the wait, so report the run's accumulated total instead of 0.
      const run = revoked?.key
        ? await runStore.accumulateUsage(runId, revoked.key, revoked.used, readTokenDetail(revoked))
        : await runStore.find(runId, { includeExpired: true });
      const usedTokens = run?.usedTokens ?? revoked?.used ?? 0;
      if (extendTtlSeconds && extendTtlSeconds > 0) {
        await runStore.extendExpiry(runId, extendTtlSeconds * 1000);
      }
      if (waiting !== undefined) await runStore.setWaiting(runId, waiting);
      // Final revoke: the run ended. Drop its in-memory tokens and stored ticket.
      if (waiting === null) await exchange?.forgetRun(runId);
      return { usedTokens, ...toolMeta, ...readTokenDetail(run ?? revoked) };
    },
  };
}
