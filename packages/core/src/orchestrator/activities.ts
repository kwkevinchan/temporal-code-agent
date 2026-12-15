import { ApplicationFailure } from '@temporalio/activity';
import { parseUpsertSearchAttributes, type PatchRef, type RunKey } from '../config';
import { discoverLiveSandboxes, type SandboxDiscoveryOptions } from './discovery';
import {
  createDefaultGrantVerifier,
  type GrantVerifier,
  type VerifiedGrant,
  type VerifyGrantInput,
} from './grant';
import { resolveRunUpstreams, servableUpstreams, type McpGatewayConfig } from './mcp/config';
import { resolveTrigger } from './mcp/runContext';
import type { LlmProxy } from './proxy';
import { branchLinksFor, countAgentRevisions as countAgentCommits, isAllowed, pushPatch } from './git';
import { PatchStore } from './patchStore';
import type { PatchStoreBackend, RunStore } from './store';

export type IssueRunKeyArgs = {
  runId: string;
  ttlSeconds: number;
  maxTokens: number;
  /**
   * Present when the workflow was started on a worker that knows about MCP.
   * Omitted for runs already in flight. Never carries an upstream token.
   */
  mcp?: { verified: boolean; requestedBy?: string | null };
};

export type McpRuntime = {
  config: McpGatewayConfig;
  /** Absolute URL sandboxes use for `/mcp`. */
  publicUrl: string;
};

export type RevokeRunKeyArgs = {
  runId: string;
  /** Extend the run row so it outlives this wait (never shortens). */
  extendTtlSeconds?: number;
  /** Waiting metadata; null clears it. Never includes answer text. */
  waiting?: { waiting: boolean; reason: string | null } | null;
};

export type OrchestratorActivities = ReturnType<typeof orchestratorActivities>;

/** What the sandbox may use for one run: a key for the proxy, never the LLM key. */
export function orchestratorActivities(
  proxy: LlmProxy | undefined,
  publicUrl: string,
  grantVerifier: GrantVerifier = createDefaultGrantVerifier(),
  patchStore: PatchStoreBackend = new PatchStore(),
  pushImpl: typeof pushPatch = pushPatch,
  discoveryOptions: SandboxDiscoveryOptions = {},
  mcp?: McpRuntime,
  runStore?: RunStore,
) {
  return {
    async verifyGrant(args: VerifyGrantInput): Promise<VerifiedGrant & { upsertSearchAttributes?: boolean }> {
      const result = await grantVerifier.verify(args);
      // Optional field on the activity result; the GrantVerifier contract is unchanged.
      // Omit when on (the default) so existing histories keep matching. Workflow code
      // cannot catch a failed upsert of an unregistered attribute, so operators turn
      // this off with UPSERT_SEARCH_ATTRIBUTES=false.
      if (!parseUpsertSearchAttributes(process.env.UPSERT_SEARCH_ATTRIBUTES)) {
        return { ...result, upsertSearchAttributes: false };
      }
      return result;
    },
    async issueRunKey(args: IssueRunKeyArgs): Promise<RunKey> {
      if (!proxy) throw ApplicationFailure.nonRetryable('No LLM key is configured on the orchestrator', 'NoLlmKey');
      let maxTokens = args.maxTokens;
      if (runStore) {
        const existing = await runStore.find(args.runId, { includeExpired: true });
        if (existing) maxTokens = Math.max(0, existing.maxTokens - existing.usedTokens);
      }
      const key = await proxy.issue(args.runId, args.ttlSeconds * 1000, maxTokens);
      const issued: RunKey = { key, baseUrl: publicUrl };
      if (runStore && args.mcp) {
        const verified = args.mcp.verified === true;
        // Only a verified grant names the initiator. Anything else is caller-supplied and dropped.
        const requestedBy = verified ? args.mcp.requestedBy : null;
        const initiator = typeof requestedBy === 'string' && requestedBy.trim() ? requestedBy.trim() : null;
        const stored = await runStore.register({
          runId: args.runId,
          trigger: resolveTrigger(),
          initiator,
          verified,
          upstreams: mcp ? resolveRunUpstreams(mcp.config, verified) : [],
          maxTokens: args.maxTokens,
          ttlMs: args.ttlSeconds * 1000,
        });
        await runStore.extendExpiry(args.runId, args.ttlSeconds * 1000);
        await runStore.setWaiting(args.runId, null);
        if (!mcp) return issued;
        if (servableUpstreams(mcp.config, stored.upstreams).length === 0) return issued;
        return { ...issued, mcpUrl: mcp.publicUrl };
      }
      if (!mcp || !args.mcp) return issued;
      return issued;
    },
    /** Lists live sandbox task queues (`agent-sandbox-<N>`) so workflow replay stays deterministic. */
    async discoverSandboxes(): Promise<string[]> {
      return discoverLiveSandboxes(discoveryOptions);
    },
    /** A repo the orchestrator can read with its own credential is handed to the sandbox as a bundle URL. */
    async sourceFor(args: { repo: string; branch: string }): Promise<{ bundleUrl?: string }> {
      if (!isAllowed(args.repo)) return {};
      return { bundleUrl: `${publicUrl.replace(/\/v1\/?$/, '')}/bundle/${args.repo}/${encodeURIComponent(args.branch)}` };
    },
    /** Fetches the patch from the orchestrator store, verifies its SHA-256, applies it, and pushes a new branch. */
    async pushAndOpenPR(args: {
      repo: string;
      baseBranch: string;
      branch: string;
      patchRef: PatchRef;
      title: string;
      revise?: boolean;
    }) {
      let patch: Buffer;
      try {
        patch = await patchStore.readVerified(args.patchRef);
      } catch (error) {
        const err = error as NodeJS.ErrnoException;
        if (err.code === 'ENOENT') {
          throw ApplicationFailure.nonRetryable(
            `patch ${args.patchRef.id} 不在 orchestrator 的 patch store（orchestrator 可能重啟過）`,
            'PatchNotFound',
          );
        }
        const message = err.message;
        if (/mismatch|invalid patch|missing patchRef|larger than/.test(message)) {
          throw ApplicationFailure.nonRetryable(message, 'PatchVerificationFailed');
        }
        throw error;
      }
      // Pushes the branch and opens a PR/MR when GIT_HOST=github|gitlab (SSH fallback returns compareUrl only).
      const pushed = await pushImpl({
        repo: args.repo,
        baseBranch: args.baseBranch,
        branch: args.branch,
        patch,
        title: args.title,
        ...(args.revise ? { revise: true } : {}),
      });
      // Only remove after push succeeds so Temporal activity retries still find the patch.
      await patchStore.remove(args.patchRef.id).catch(() => {});
      return pushed;
    },
    /**
     * Links to an existing branch and its open PR/MR, for display while waiting.
     * Read-only and best effort: a failed lookup returns whatever links are known.
     */
    async branchLinks(args: {
      repo: string;
      baseBranch: string;
      branch: string;
    }): Promise<{ branchUrl?: string; changeUrl?: string }> {
      return branchLinksFor(args);
    },
    /** Counts code-agent commits on `targetBranch` that are not on `baseBranch`. */
    async countAgentRevisions(args: {
      repo: string;
      baseBranch: string;
      targetBranch: string;
    }): Promise<number> {
      return countAgentCommits(args);
    },
    async revokeRunKey(args: RevokeRunKeyArgs): Promise<{ usedTokens: number }> {
      const revoked = await proxy?.revoke(args.runId);
      if (!runStore) return { usedTokens: revoked?.used ?? 0 };
      let usedTokens: number;
      if (revoked?.key) {
        const acc = await runStore.accumulateUsage(args.runId, revoked.key, revoked.used);
        usedTokens = acc ? acc.usedTokens : revoked.used;
      } else {
        // The key row is gone (swept after its TTL, which can happen during a long
        // wait). Its usage was already added to the run total when it was revoked
        // before the wait, so report the run's accumulated total instead of 0.
        usedTokens = (await runStore.find(args.runId, { includeExpired: true }))?.usedTokens ?? 0;
      }
      if (args.extendTtlSeconds && args.extendTtlSeconds > 0) {
        await runStore.extendExpiry(args.runId, args.extendTtlSeconds * 1000);
      }
      if (args.waiting !== undefined) {
        await runStore.setWaiting(args.runId, args.waiting);
      }
      return { usedTokens };
    },
  };
}
