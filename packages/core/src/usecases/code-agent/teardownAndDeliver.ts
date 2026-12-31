import { changeTitle, verificationText } from '../../domain/shared/changeText';
import { noChangesResult, type CodeAgentResult } from '../../domain/shared/coderResult';
import type { AgentResult, PatchRef } from '../../domain/shared/constants';
import { messageOf } from '../../domain/shared/errorMessage';
import type { PushResult } from '../ports/orchestratorActivities';
import type { CodeAgentRun } from './runState';
import { pushedSummary, verifyFailedSummary, type Artifact } from './runText';

/**
 * Capture a chain-end snapshot before revoking the run key (snapshot upload authenticates with it),
 * then revoke the key, release our own lease, and clean up the worktree.
 * On snapshot failure (including snapshot_too_large), preserve the previous snapshot and still release.
 */
export async function teardownCodeAgentRun(run: CodeAgentRun): Promise<void> {
  const { handle, keys, runtime, workspace } = run;
  const { sandboxProvider } = run.deps;
  try {
    await workspace.snapshot(sandboxProvider, handle, () => keys.forSnapshot());
  } catch (error) {
    runtime.log.warn('workspace snapshot capture failed; keeping previous snapshot', {
      workspaceId: workspace.id,
      error: messageOf(error),
    });
  }
  await keys.close();
  await workspace.release();
  if (handle && !workspace.delegated) await sandboxProvider.kill(handle);
}

/** Pushes the coder's verified patch, or reports why there is nothing to push. */
export async function deliverResult(run: CodeAgentRun, repoMemoryOn: boolean): Promise<CodeAgentResult> {
  const { artifacts, coder, keys, scratchOnly } = run;
  const { usedTokens } = keys;
  const result = run.result!;
  if (!coder || scratchOnly) return { ...result, artifacts: coder ? artifacts : result.artifacts, usedTokens };
  const noChanges = noChangesResult({ ...result, artifacts }, usedTokens);
  if (noChanges) return noChanges;
  if (!run.verifyPassed) return { summary: verifyFailedSummary(run), artifacts, usedTokens };
  return pushChanges(run, result, result.patchRef!, repoMemoryOn);
}

async function pushChanges(
  run: CodeAgentRun,
  result: AgentResult,
  patchRef: PatchRef,
  repoMemoryOn: boolean,
): Promise<CodeAgentResult> {
  const { artifacts, input, taskId } = run;
  const branch = input.targetBranch ?? `code-agent/${input.workspaceKey}-${taskId}`;
  const pushed = await run.deps.git.pushAndOpenPR({
    repo: input.repo,
    baseBranch: input.baseBranch,
    branch,
    patchRef,
    title: changeTitle(input.prTitle, run.prTitle, input.spec),
    // A revision keeps the description of the existing PR/MR, which a person may have edited.
    ...(input.targetBranch ? { revise: true } : description(run, result)),
  });
  run.workspace.pushedPatchSha256 = patchRef.sha256;
  const memory = repoMemoryOn ? await proposeMemory(run, result.summary, branch, pushed) : undefined;
  return {
    summary: pushedSummary(result.summary, pushed, artifacts, memory?.note ?? ''),
    artifacts: [
      ...(pushed.changeUrl ? [{ name: 'change', description: pushed.changeUrl }] : []),
      { name: 'branch', description: pushed.branchUrl },
      { name: 'compare', description: pushed.compareUrl },
      ...(memory ? [memory.artifact] : []),
      ...artifacts,
    ],
    usedTokens: run.keys.usedTokens,
  };
}

/** The description template and the values its placeholders take after verification. */
function description(run: CodeAgentRun, result: AgentResult) {
  const body = run.prBody ?? run.prTemplate;
  return {
    ...(body ? { body } : {}),
    summary: result.summary,
    verification: verificationText(run.lastVerify),
    workflowId: run.workflowId,
  };
}

/** Skipped when the coder wrote no candidate learnings, which is always the case with the switch off in the sandbox. */
async function proposeMemory(
  { deps, input, memoryCandidates }: CodeAgentRun,
  summary: string,
  branch: string,
  { files, changeUrl, branchUrl }: PushResult,
): Promise<{ note: string; artifact: Artifact } | undefined> {
  if (!memoryCandidates) return undefined;
  try {
    const memory = await deps.git.proposeRepoMemory?.({
      repo: input.repo,
      baseBranch: input.baseBranch,
      branch,
      spec: input.spec,
      summary,
      files,
      memoryCandidates,
      ...(changeUrl ? { changeUrl } : {}),
      ...(branchUrl ? { branchUrl } : {}),
    });
    if (memory?.status !== 'committed') return undefined;
    const link = memory.changeUrl ?? memory.branchUrl ?? changeUrl ?? branchUrl;
    return {
      note: link ? `\n- **Memory**: ${link}` : '\n- **Memory**: commit added',
      artifact: { name: 'repo-memory', description: link ?? memory.sha ?? 'committed' },
    };
  } catch {
    // A failed memory proposal must not fail the run.
    return undefined;
  }
}
