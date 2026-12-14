import { ApplicationFailure } from '@temporalio/activity';
import type { PatchRef, RunKey } from '../config';
import { discoverLiveSandboxes, type SandboxDiscoveryOptions } from './discovery';
import {
  createDefaultGrantVerifier,
  type GrantVerifier,
  type VerifiedGrant,
  type VerifyGrantInput,
} from './grant';
import type { LlmProxy } from './proxy';
import { countAgentRevisions as countAgentCommits, isAllowed, pushPatch } from './git';
import { PatchStore } from './patchStore';
import type { PatchStoreBackend } from './store';

export type OrchestratorActivities = ReturnType<typeof orchestratorActivities>;

/** What the sandbox may use for one run: a key for the proxy, never the LLM key. */
export function orchestratorActivities(
  proxy: LlmProxy | undefined,
  publicUrl: string,
  grantVerifier: GrantVerifier = createDefaultGrantVerifier(),
  patchStore: PatchStoreBackend = new PatchStore(),
  pushImpl: typeof pushPatch = pushPatch,
  discoveryOptions: SandboxDiscoveryOptions = {},
) {
  return {
    async verifyGrant(args: VerifyGrantInput): Promise<VerifiedGrant> {
      return grantVerifier.verify(args);
    },
    async issueRunKey(args: { runId: string; ttlSeconds: number; maxTokens: number }): Promise<RunKey> {
      if (!proxy) throw ApplicationFailure.nonRetryable('No LLM key is configured on the orchestrator', 'NoLlmKey');
      return { key: await proxy.issue(args.runId, args.ttlSeconds * 1000, args.maxTokens), baseUrl: publicUrl };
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
    /** Counts code-agent commits on `targetBranch` that are not on `baseBranch`. */
    async countAgentRevisions(args: {
      repo: string;
      baseBranch: string;
      targetBranch: string;
    }): Promise<number> {
      return countAgentCommits(args);
    },
    async revokeRunKey(args: { runId: string }): Promise<{ usedTokens: number }> {
      return { usedTokens: (await proxy?.revoke(args.runId))?.used ?? 0 };
    },
  };
}
