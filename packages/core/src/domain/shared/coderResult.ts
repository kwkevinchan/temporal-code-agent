import type { AgentResult } from './constants';
import type { TokenDetail } from './tokenDetail';
import { truncateHeadTail } from './truncate';

export type CodeAgentResult = AgentResult & TokenDetail & {
  usedTokens?: number;
  toolCalls?: number;
  reason?: string;
  workspaceId?: string;
  /** Only in the sandbox of a parent, which must not keep the pushed patch in its snapshot. */
  pushedPatchSha256?: string;
};

/**
 * When the coder changed no file there is nothing to push: the run ends with
 * the agent's report instead of failing on an empty patch. Returns undefined
 * when there is a patch reference to push.
 */
export function noChangesResult(result: AgentResult, usedTokens: number): CodeAgentResult | undefined {
  if (result.patchRef && result.patchRef.bytes > 0) return undefined;
  const summary = `${result.summary}\n\nNo changes: the coder changed no files, so no branch was pushed.`;
  return {
    summary: truncateHeadTail(summary, 2000),
    artifacts: result.artifacts,
    usedTokens,
  };
}
