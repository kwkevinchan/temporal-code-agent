import type { AgentResult } from './constants';
import { truncateHeadTail } from './truncate';

export type CodeAgentResult = AgentResult & {
  usedTokens?: number;
  toolCalls?: number;
  reason?: string;
  workspaceId?: string;
};

/**
 * When the coder changed no file there is nothing to push: the run ends with
 * the agent's report instead of failing on an empty patch. Returns undefined
 * when there is a patch reference to push.
 */
export function noChangesResult(result: AgentResult, usedTokens: number): CodeAgentResult | undefined {
  if (result.patchRef && result.patchRef.bytes > 0) return undefined;
  const summary = `${result.summary}\n\n沒有變更：coder 沒有改任何檔案，沒有推分支。`;
  return {
    summary: truncateHeadTail(summary, 2000),
    artifacts: result.artifacts,
    usedTokens,
  };
}
