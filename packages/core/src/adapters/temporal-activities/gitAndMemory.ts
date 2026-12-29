import { ApplicationFailure } from '@temporalio/activity';
import type { PatchStoreBackend, RunStore } from '../../domain/ledger/ports';
import type { PatchRef } from '../../domain/shared/constants';
import type { OrchestratorActivities } from '../../usecases/ports/orchestratorActivities';
import { workflowUrlFor } from '../env-config/changeTextEnv';
import { isReadable } from '../env-config/repoAllowlistEnv';
import { branchLinksFor, countAgentRevisions, pushPatch } from '../git-cli/gitCli';
import type { LlmAuthProvider } from '../llm-client/llmAuth';
import { recordAllowedBundleBaseCommit } from '../repo-access/repoAccess';
import { proposeRepoMemory } from '../repo-memory/repoMemory';
import { orchestratorBaseUrl } from '../env-config/parse';

type GitAndMemoryActivities = Pick<
  OrchestratorActivities,
  'sourceFor' | 'pushAndOpenPR' | 'branchLinks' | 'countAgentRevisions' | 'proposeRepoMemory'
>;

export type GitAndMemoryDeps = {
  publicUrl: string;
  patchStore: PatchStoreBackend;
  pushImpl?: typeof pushPatch;
  runStore?: RunStore;
  llmAuth?: LlmAuthProvider;
};

async function readPatch(patchStore: PatchStoreBackend, patchRef: PatchRef): Promise<Buffer> {
  try {
    return await patchStore.readVerified(patchRef);
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') {
      throw ApplicationFailure.nonRetryable(
        `patch ${patchRef.id} is not in the patch store of the orchestrator (it may have restarted)`,
        'PatchNotFound',
      );
    }
    if (/mismatch|invalid patch|missing patchRef|larger than/.test(message)) {
      throw ApplicationFailure.nonRetryable(message, 'PatchVerificationFailed');
    }
    throw error;
  }
}

export function createGitAndMemoryActivities({
  publicUrl,
  patchStore,
  pushImpl = pushPatch,
  runStore,
  llmAuth,
}: GitAndMemoryDeps): GitAndMemoryActivities {
  return {
    /** A repo the orchestrator can read with its own credential is handed to the sandbox as a bundle URL. */
    async sourceFor({ repo, branch, baseCommit, runId }) {
      if (!isReadable(repo)) return {};
      if (baseCommit && runStore && runId) {
        await recordAllowedBundleBaseCommit(runStore, runId, repo, branch, baseCommit);
      }
      const query = baseCommit ? `?baseCommit=${encodeURIComponent(baseCommit)}` : '';
      const orchestratorUrl = orchestratorBaseUrl(publicUrl);
      return { bundleUrl: `${orchestratorUrl}/bundle/${repo}/${encodeURIComponent(branch)}${query}` };
    },
    /** Fetches the patch from the orchestrator store, verifies its SHA-256, applies it, and pushes a new branch. */
    async pushAndOpenPR({ patchRef, ...input }) {
      const patch = await readPatch(patchStore, patchRef);
      const workflowUrl = input.workflowId ? workflowUrlFor(input.workflowId) : undefined;
      // Pushes the branch and opens a PR/MR when GIT_HOST=github|gitlab (SSH fallback returns compareUrl only).
      const pushed = await pushImpl({ ...input, patch, ...(workflowUrl ? { workflowUrl } : {}) });
      // Only remove after push succeeds so Temporal activity retries still find the patch.
      await patchStore.remove(patchRef.id).catch(() => {});
      return pushed;
    },
    /**
     * Links to an existing branch and its open PR/MR, for display while waiting.
     * Read-only and best effort: a failed lookup returns whatever links are known.
     */
    branchLinks: args => branchLinksFor(args),
    /** Counts code-agent commits on `targetBranch` that are not on `baseBranch`. */
    countAgentRevisions: args => countAgentRevisions(args),
    /**
     * Distil a successful coder push into `.ai-chat/memory/*.md` on the same
     * branch. Never fails the run: every error is returned as a status.
     */
    async proposeRepoMemory(args) {
      const result = await proposeRepoMemory(args, { llmAuth });
      if (result.status === 'error') {
        console.warn(`[repo-memory] proposeRepoMemory failed: ${result.reason ?? 'unknown error'}`);
      }
      return result;
    },
  };
}
