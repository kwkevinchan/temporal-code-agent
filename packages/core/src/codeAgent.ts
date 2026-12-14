import { ApplicationFailure } from '@temporalio/workflow';
import {
  DEFAULT_MAX_REVISIONS,
  DEFAULT_MAX_VERIFY_ATTEMPTS,
  type AgentResult,
  type VerifyResult,
} from './config';
import { noChangesResult, type CodeAgentResult } from './coderResult';
import { readInput } from './input';
import type { OrchestratorActivities } from './orchestrator/activities';
import {
  isSandboxUnavailableError,
  type SandboxHandle,
  type SandboxProvider,
} from './sandbox/provider';
import { truncateHeadTail } from './truncate';

export const MAX_SANDBOX_RETRIES = 2;
const ATTEMPT_TTL_SECONDS = 45 * 60;
const MAX_FINAL_SUMMARY_CHARS = 2000;
const MAX_FILES_LIST_CHARS = 400;
const MAX_BASH_LIST_CHARS = 500;

type Artifact = { name: string; description?: string };

export type CodeAgentWorkflowDeps = {
  orchestrator: Pick<OrchestratorActivities, 'verifyGrant' | 'issueRunKey' | 'sourceFor' | 'revokeRunKey'>;
  git: Pick<OrchestratorActivities, 'pushAndOpenPR' | 'countAgentRevisions'>;
  sandboxProvider: SandboxProvider;
  workflowInfo: () => { workflowId: string; runId: string };
  nonCancellable: <T>(fn: () => Promise<T>) => Promise<T>;
};

/**
 * Ends the run with a conclusion when a human is needed.
 */
async function concludeNeedsHuman(
  outcome: { reason: string; summary: string; artifacts?: Artifact[]; usedTokens?: number },
): Promise<CodeAgentResult> {
  return {
    summary: outcome.summary,
    artifacts: outcome.artifacts ?? [],
    usedTokens: outcome.usedTokens ?? 0,
    reason: outcome.reason,
  };
}

function formatVerifyArtifact(round: number, maxAttempts: number, verify: VerifyResult): Artifact {
  if (verify.skipped) {
    return { name: 'verify', description: `round ${round}/${maxAttempts}: skipped (no verify commands configured)` };
  }
  if (verify.passed) {
    const ran = verify.steps.map(s => s.command).join(' && ');
    return { name: 'verify', description: `round ${round}/${maxAttempts}: passed (${ran})` };
  }
  const failedStep = verify.steps[verify.steps.length - 1];
  const exitText = failedStep ? ` (exit ${failedStep.exitCode})` : '';
  return {
    name: 'verify',
    description: `round ${round}/${maxAttempts}: failed at \`${verify.failedCommand ?? 'unknown'}\`${exitText}`,
  };
}

function buildRetrySpec(baseSpec: string, round: number, maxAttempts: number, lastVerify: VerifyResult): string {
  const failedCmd = lastVerify.failedCommand ?? 'verify';
  const details = lastVerify.errorOutput ?? '(no output)';
  return (
    `${baseSpec}\n\n` +
    `---\n` +
    `自動驗證失敗（第 ${round - 1}/${maxAttempts} 輪），請直接在目前工作目錄修正後重試（第 ${round}/${maxAttempts} 輪）。\n` +
    `失敗指令：${failedCmd}\n` +
    `錯誤輸出（已截斷）：\n${details}`
  );
}

/**
 * Pure workflow implementation parameterized by `SandboxProvider` and
 * orchestrator dependencies so workflow tests can run with a fake sandbox
 * without touching task queues or Pods.
 *
 * Kept out of `workflows.ts` so the Temporal worker only registers
 * `codeAgentWorkflow` as a workflow type.
 */
export async function runCodeAgentWorkflow(
  args: unknown[],
  deps: CodeAgentWorkflowDeps,
): Promise<CodeAgentResult> {
  let input;
  try {
    input = readInput(args);
  } catch (error) {
    throw ApplicationFailure.nonRetryable((error as Error).message, 'BadInput');
  }

  const info = deps.workflowInfo();
  const verifiedGrant = await deps.orchestrator.verifyGrant({
    grant: input.aiChatGrant,
    workflowId: info.workflowId,
    runId: info.runId,
    requestedBy: input.aiChat?.requestedBy,
    approvedBy: input.aiChat?.approvedBy,
  });

  const coder = input.subagentType === 'coder';
  const maxAttempts = input.maxVerifyAttempts ?? DEFAULT_MAX_VERIFY_ATTEMPTS;
  const maxRevisions = input.maxRevisions ?? DEFAULT_MAX_REVISIONS;
  if (coder && input.targetBranch) {
    const revisionCount = await deps.git.countAgentRevisions({
      repo: input.repo,
      baseBranch: input.baseBranch,
      targetBranch: input.targetBranch,
    });
    if (revisionCount >= maxRevisions) {
      return concludeNeedsHuman({
        reason: 'revision_limit',
        summary: `來回次數達上限（${revisionCount}/${maxRevisions}）`,
      });
    }
  }
  const runId = `${info.workflowId}/${info.runId}`;
  // Size TTL across failover attempts (which reset coder verify rounds from 1: up to
  // (MAX_SANDBOX_RETRIES + 1) * maxAttempts * 60m for coder, (MAX_SANDBOX_RETRIES + 1) * 45m
  // for researcher). Token budget stays shared across failover attempts; finally revokes immediately.
  // MCP run context rides on the existing issueRunKey call: a new activity would change the
  // command sequence and fail replay, extra activity arguments do not. The initiator comes only
  // from a verified grant; input.aiChat on its own is caller-supplied and never trusted.
  const requestedBy = verifiedGrant.verified ? verifiedGrant.requestedBy : null;
  const { key, baseUrl, mcpUrl } = await deps.orchestrator.issueRunKey({
    runId,
    ttlSeconds: coder
      ? (MAX_SANDBOX_RETRIES + 1) * maxAttempts * 60 * 60
      : (MAX_SANDBOX_RETRIES + 1) * ATTEMPT_TTL_SECONDS,
    maxTokens: coder ? 200_000 * maxAttempts : 200_000,
    mcp: { verified: verifiedGrant.verified, requestedBy },
  });
  // The start of a run id is a timestamp (UUIDv7): only the end is unique.
  const taskId = info.runId.replace(/-/g, '').slice(-12).toLowerCase();
  const execAgent = (agentHandle: SandboxHandle, spec: string) =>
    deps.sandboxProvider.exec(agentHandle, {
      workspaceKey: input.workspaceKey,
      subagentType: input.subagentType,
      spec,
      llmBaseUrl: baseUrl,
      runKey: key,
      ...(mcpUrl ? { mcpUrl } : {}),
      maxSeconds: 40 * 60,
    });
  let usedTokens = 0;
  let result!: AgentResult;
  let handle: SandboxHandle | undefined;
  const collectedArtifacts: Artifact[] = [];
  let verifyPassed = true;
  let lastVerify: VerifyResult | undefined;
  let completedRounds = 0;

  try {
    const checkoutBranch = coder && input.targetBranch ? input.targetBranch : input.baseBranch;
    const source = await deps.orchestrator.sourceFor({ repo: input.repo, branch: checkoutBranch });

    for (let attempt = 0; attempt <= MAX_SANDBOX_RETRIES; attempt++) {
      // Reset per-sandbox state before each attempt so failover starts cleanly on the surviving shard.
      collectedArtifacts.length = 0;
      verifyPassed = !coder;
      lastVerify = undefined;
      completedRounds = 0;

      try {
        handle = await deps.sandboxProvider.create({
          workspaceKey: input.workspaceKey,
          repo: input.repo,
          baseBranch: input.baseBranch,
          taskId,
          ...(checkoutBranch !== input.baseBranch ? { checkoutBranch } : {}),
          ...(source.bundleUrl ? { bundleUrl: source.bundleUrl, runKey: key } : {}),
        });

        if (!coder) {
          result = await execAgent(handle, input.spec);
        } else {
          for (let round = 1; round <= maxAttempts; round++) {
            completedRounds = round;
            const roundSpec =
              round === 1 || !lastVerify
                ? input.spec
                : buildRetrySpec(input.spec, round, maxAttempts, lastVerify);
            result = await execAgent(handle, roundSpec);
            collectedArtifacts.push(...result.artifacts);
            if (!result.patchRef) {
              // No file changes to verify or push.
              break;
            }
            const verified = await deps.sandboxProvider.verify(handle, {
              workspaceKey: input.workspaceKey,
              ...(input.verifyCommands ? { commands: input.verifyCommands } : {}),
              ...(input.verifyCwd ? { cwd: input.verifyCwd } : {}),
            });
            collectedArtifacts.push(formatVerifyArtifact(round, maxAttempts, verified));
            lastVerify = verified;
            if (verified.passed) {
              verifyPassed = true;
              break;
            }
          }
        }
        break;
      } catch (error) {
        if (attempt < MAX_SANDBOX_RETRIES && isSandboxUnavailableError(error)) {
          if (handle) {
            const failed = handle;
            handle = undefined;
            await deps.sandboxProvider.kill(failed).catch(() => {});
          }
          continue;
        }
        throw error;
      }
    }
  } finally {
    // Also when the run is cancelled or fails: revoke the key before killing the sandbox
    // so a failing kill activity never leaves the run key live until TTL expiry.
    await deps.nonCancellable(async () => {
      usedTokens = (await deps.orchestrator.revokeRunKey({ runId })).usedTokens;
      if (handle) {
        await deps.sandboxProvider.kill(handle);
      }
    });
  }

  if (coder) {
    const noChanges = noChangesResult({ ...result, artifacts: collectedArtifacts }, usedTokens);
    if (noChanges) return noChanges;

    if (!verifyPassed) {
      const failedCmd = lastVerify?.failedCommand ?? 'unknown';
      const header =
        `驗證失敗（已嘗試 ${completedRounds}/${maxAttempts} 輪），未推分支。\n` +
        `最後失敗指令：${failedCmd}\n` +
        `失敗原因：\n`;
      const budget = Math.max(0, MAX_FINAL_SUMMARY_CHARS - Array.from(header).length);
      const reason = truncateHeadTail(lastVerify?.errorOutput ?? '(no output)', budget);
      return {
        summary: truncateHeadTail(`${header}${reason}`, MAX_FINAL_SUMMARY_CHARS),
        artifacts: collectedArtifacts,
        usedTokens,
      };
    }

    // approval is not built yet: the orchestrator pushes a branch for a person to review.
    const pushed = await deps.git.pushAndOpenPR({
      repo: input.repo,
      baseBranch: input.baseBranch,
      branch: input.targetBranch ?? `code-agent/${input.workspaceKey}-${taskId}`,
      patchRef: result.patchRef!,
      title: input.spec.split('\n')[0],
      ...(input.targetBranch ? { revise: true } : {}),
    });
    const filesPart = truncateHeadTail(pushed.files.join(', '), MAX_FILES_LIST_CHARS);
    const changeLine = pushed.changeUrl ? `PR／MR：${pushed.changeUrl}` : `開 PR：${pushed.compareUrl}`;
    const reviewNote = pushed.changeUrl ? '' : '（未開 PR，等人審）';
    const meta = `\n\n分支：${pushed.branchUrl}\n${changeLine}\n變更檔案：${filesPart}${reviewNote}`;
    const bashRaw = collectedArtifacts
      .filter(a => a.name === 'bash')
      .map(a => a.description)
      .filter(Boolean)
      .join('\n');
    const bashSection = bashRaw
      ? `\nsandbox 內執行的指令：\n${truncateHeadTail(bashRaw, MAX_BASH_LIST_CHARS)}`
      : '';
    const fixedLen = Array.from(meta).length + Array.from(bashSection).length;
    const summaryBudget = Math.max(0, MAX_FINAL_SUMMARY_CHARS - fixedLen);
    const agentPart = truncateHeadTail(result.summary, summaryBudget);
    return {
      summary: `${agentPart}${meta}${bashSection}`,
      artifacts: [
        ...(pushed.changeUrl ? [{ name: 'change', description: pushed.changeUrl }] : []),
        { name: 'branch', description: pushed.branchUrl },
        { name: 'compare', description: pushed.compareUrl },
        ...collectedArtifacts,
      ],
      usedTokens,
    };
  }
  return { ...result, usedTokens };
}
