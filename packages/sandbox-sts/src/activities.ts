import { ApplicationFailure } from '@temporalio/common';
import { spawn } from 'node:child_process';
import { chmod, lstat, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  MAX_MEMORY_CANDIDATE_CHARS,
  MAX_QUESTION_CHARS,
  MAX_PR_BODY_CHARS,
  PR_BODY_REL,
  PR_TITLE_REL,
  parseChangeTextEnv,
  shortTitle,
  parseMaxPatchBytes,
  parseSnapshotMaxBytes,
  repoMemoryEnabled,
  type AgentResult,
  type PatchRef,
  type PrepareInput,
  type Prepared,
  type RunAgentInput,
  type SnapshotWorkspaceInput,
  type SnapshotWorkspaceResult,
  type VerifyInput,
  type VerifyResult,
  type WorkspaceActivityLease,
} from '@temporal-code-agent/core/config';
import { truncateHeadTail } from '@temporal-code-agent/core/truncate';
import { isWorkspaceError } from '@temporal-code-agent/core/workspaceTypes';
import type { AgentRunInput, AgentRunResult, AgentRunner } from '@temporal-code-agent/core/agentRunner';
import { readContainedFile, resolveTemplate } from './changeText';
import { withLock } from './fileLock';
import { MEMORY_PATH, QUESTION_PATH, isGitDirectory } from './git';
import { createAgentRunner } from './openCodeRunner';
import { hasHeldConfig, restoreProjectConfig } from './projectConfig';
import { startLeaseHeartbeat, uploadPatchFile, uploadSnapshotArchive } from './orchestratorHttp';
import { lockFile } from './paths';
import { syncReferenceRepos } from './refRepos';
import { packWorkspaceSnapshot } from './snapshot';
import { runVerify } from './verify';
import { changedFiles, cleanupWorktree, prepare, touch, writePatchFile } from './workspace';

const DEFAULT_HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS ?? 30_000);

/** Without a task there is nothing to report to and nothing that cancels. */
const NO_TASK_CONTEXT: ActivityContextLike = {
  heartbeat: () => {},
  cancellationSignal: new AbortController().signal,
};

/** Reads a file the coder left in the worktree, and deletes it. A symlink out of the worktree is ignored. */
async function takeSidecar(workdir: string, rel: string, maxChars: number): Promise<string | undefined> {
  const file = await readContainedFile(workdir, rel);
  if (file.status !== 'ok') return undefined;
  await rm(join(workdir, rel), { force: true }).catch(() => {});
  const trimmed = file.text.trim();
  return trimmed ? truncateHeadTail(trimmed, maxChars) : undefined;
}

/** A question file that came with the checkout is not a question of this run. */
async function removeCheckedOutQuestion(workdir: string): Promise<void> {
  // Never delete through a linked directory.
  const parent = await lstat(join(workdir, dirname(QUESTION_PATH))).catch(() => undefined);
  // Recursive, because a checkout can hold a directory of that name.
  if (parent?.isDirectory()) await rm(join(workdir, QUESTION_PATH), { recursive: true, force: true });
}

/** The pull request text the coder wrote, or the template that stands in for a missing description. */
async function collectChangeText(workdir: string, template: string | undefined, skipPrBody?: boolean) {
  const prTitle = shortTitle((await takeSidecar(workdir, PR_TITLE_REL, MAX_PR_BODY_CHARS)) ?? '');
  const prBody = await takeSidecar(workdir, PR_BODY_REL, MAX_PR_BODY_CHARS);
  return {
    ...(prTitle ? { prTitle } : {}),
    ...(skipPrBody ? {} : prBody ? { prBody } : template ? { prTemplate: template } : {}),
  };
}

async function ensureWorktreeExists(workdir: string): Promise<void> {
  const present = await stat(workdir).then(
    info => info.isDirectory(),
    () => false,
  );
  if (!present) {
    throw ApplicationFailure.nonRetryable(
      `workspace worktree does not exist on this sandbox: ${workdir}`,
      'workspace_lost',
    );
  }
}

export type ActivityContextLike = {
  heartbeat: (details?: unknown) => void;
  cancellationSignal: AbortSignal;
};

export type SandboxActivitiesDeps = {
  runner?: AgentRunner;
  heartbeatMs?: number;
  getContext?: () => ActivityContextLike;
  lockFilePath?: (workspaceKey: string) => string;
  exportSession?: (sessionId: string) => Promise<string>;
};

/**
 * Starts the periodic activity heartbeat, the immediate `queued` beat,
 * and (when a workspace lease is attached) a periodic HTTP lease heartbeat to
 * the orchestrator proxy so long activities never lose their workspace lease.
 * Caller clears it in `finally`.
 */
function startHeartbeat(
  context: ActivityContextLike | undefined,
  phase: string,
  everyMs: number,
  workspaceLease?: WorkspaceActivityLease,
): () => void {
  const timer = context && setInterval(() => context.heartbeat(phase), everyMs);
  timer?.unref();
  context?.heartbeat('queued');
  const stopLeaseHeartbeat = startLeaseHeartbeat(workspaceLease, everyMs);
  return () => {
    clearInterval(timer);
    stopLeaseHeartbeat();
  };
}

/** Reports a `WorkspaceError` to Temporal as a non-retryable failure typed by its code. */
async function withWorkspaceErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (isWorkspaceError(error)) throw ApplicationFailure.nonRetryable(error.message, error.code);
    throw error;
  }
}

function spawnQuiet(cmd: string, args: string[]) {
  return new Promise<void>(resolve => spawn(cmd, args, { stdio: 'ignore' }).on('close', () => resolve()));
}

/** Collects what a coder run leaves behind: shell log, sidecar files, and the uploaded patch. */
async function collectCoderResult(input: RunAgentInput, run: AgentRunResult, gitRepo: boolean, template?: string) {
  const question = await takeSidecar(input.path, QUESTION_PATH, MAX_QUESTION_CHARS);
  const memoryCandidates = repoMemoryEnabled()
    ? await takeSidecar(input.path, MEMORY_PATH, MAX_MEMORY_CANDIDATE_CHARS)
    : undefined;
  return {
    artifacts: run.bashLog.map(line => ({ name: 'bash', description: line })),
    ...(gitRepo ? await collectChangeText(input.path, template, input.skipPrBody) : {}),
    ...(gitRepo ? await uploadChanges(input) : {}),
    ...(question ? { question } : {}),
    ...(memoryCandidates ? { memoryCandidates } : {}),
  };
}

async function uploadChanges(input: RunAgentInput): Promise<{ patchRef?: PatchRef }> {
  const maxPatchBytes = parseMaxPatchBytes(process.env.MAX_PATCH_BYTES);
  const patch = await writePatchFile(input.path, `${input.path}.patch`, maxPatchBytes);
  if (!patch) return {};
  try {
    return { patchRef: await uploadPatchFile(input, patch) };
  } finally {
    await rm(patch.filePath, { force: true }).catch(() => {});
  }
}

async function assertUnchanged(workdir: string): Promise<void> {
  const changed = await changedFiles(workdir);
  if (changed.length > 0) throw new Error(`a read-only run changed files: ${changed.slice(0, 5).join(', ')}`);
}

/**
 * Factory for sandbox activities parameterized by `AgentRunner`,
 * keeping workspace locking, read-only permissions, heartbeats, patch
 * upload, and chain-end snapshots independent of the underlying coding agent.
 */
export function createSandboxActivities(deps: SandboxActivitiesDeps = {}) {
  const getRunner = () => deps.runner ?? createAgentRunner();
  const heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const getContext = deps.getContext ?? (() => NO_TASK_CONTEXT);
  const resolveLockFile = deps.lockFilePath ?? lockFile;

  /**
   * Runs one step in an existing worktree with heartbeats. The step gets a
   * `locked` helper: tasks with the same workspaceKey queue on that flock.
   */
  async function inWorktree<T>(
    input: { path: string; workspaceKey: string; workspaceLease?: WorkspaceActivityLease },
    phase: string,
    step: (locked: <R>(fn: () => Promise<R>) => Promise<R>, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const context = getContext();
    const signal = context.cancellationSignal;
    const stopHeartbeat = startHeartbeat(context, phase, heartbeatMs, input.workspaceLease);
    try {
      await ensureWorktreeExists(input.path);
      const locked = <R>(fn: () => Promise<R>) => withLock(resolveLockFile(input.workspaceKey), fn, signal);
      // A read-only run that was cut off can leave files aside. No step may see them as deleted.
      if (await hasHeldConfig(input.path)) await locked(() => restoreProjectConfig(input.path));
      return await step(locked, signal);
    } finally {
      stopHeartbeat();
      await touch(input.path).catch(() => {});
    }
  }

  return {
    async prepareWorkspace(input: PrepareInput): Promise<Prepared> {
      const stopHeartbeat = startHeartbeat(getContext(), 'preparing', heartbeatMs, input.workspaceLease);
      try {
        return await withWorkspaceErrors(() => prepare(input));
      } finally {
        stopHeartbeat();
      }
    },

    async cleanupWorkspace(input: { path: string }): Promise<void> {
      await cleanupWorktree(input.path);
    },

    async snapshotWorkspace(input: SnapshotWorkspaceInput): Promise<SnapshotWorkspaceResult> {
      return inWorktree(input, 'snapshotting', async locked => {
        const { archive, envelope } = await withWorkspaceErrors(() =>
          locked(() =>
            packWorkspaceSnapshot({
              workdir: input.path,
              sessionId: input.sessionId,
              repo: input.repo,
              baseBranch: input.baseBranch,
              pushedPatchSha256: input.pushedPatchSha256,
              maxBytes: input.maxBytes ?? parseSnapshotMaxBytes(process.env),
              ...(deps.exportSession ? { exportSession: deps.exportSession } : {}),
            }),
          ),
        );
        const patchRef = await uploadSnapshotArchive(input, archive);
        const opencodeSessionId = envelope.opencodeSession?.sessionId;
        return {
          patchRef,
          kind: envelope.kind,
          ...(envelope.repo ? { repo: envelope.repo } : {}),
          ...(envelope.baseBranch ? { baseBranch: envelope.baseBranch } : {}),
          ...(envelope.baseCommit ? { baseCommit: envelope.baseCommit } : {}),
          ...(opencodeSessionId ? { opencodeSessionId } : {}),
          compression: 'gzip',
          createdAt: envelope.createdAt,
        };
      });
    },

    async verifyWorkspace(input: VerifyInput): Promise<VerifyResult> {
      return inWorktree(input, 'verifying', async (locked, signal) => {
        const result = await locked(() => runVerify(input, { signal }));
        if (signal.aborted) {
          throw ApplicationFailure.retryable('sandbox worker shutting down', 'SandboxShutdown');
        }
        return result;
      });
    },

    async runAgent(input: RunAgentInput): Promise<AgentResult> {
      const writes = input.role === 'coder';
      return inWorktree(input, 'running', async (locked, signal) => {
        // Belt and braces for a read-only run: take write permission away from the files too.
        if (!writes) {
          await chmod(input.path, 0o555);
          await spawnQuiet('chmod', ['-R', 'a-w', input.path]);
        }
        try {
          const runner = getRunner();
          let template: string | undefined;
          const run = await locked(async () => {
            if (writes) await removeCheckedOutQuestion(input.path);
            // Only a coder in a repository can end in a pull request. The template is read before
            // this agent round runs.
            let changeRequest: AgentRunInput['changeRequest'];
            if (writes && (await isGitDirectory(input.path))) {
              const settings = parseChangeTextEnv();
              template = input.skipPrBody ? undefined : await resolveTemplate(input.path, input, settings);
              const { titlePrompt, titleFormat } = settings;
              changeRequest = {
                ...(titlePrompt ? { titlePrompt } : {}),
                ...(titleFormat ? { titleFormat } : {}),
                ...(template ? { template } : {}),
              };
            }
            const refs = await syncReferenceRepos({
              workspaceKey: input.workspaceKey,
              taskId: basename(input.path),
              llmBaseUrl: input.llmBaseUrl,
              runKey: input.runKey,
            });
            return runner.run({
              workdir: input.path,
              spec: input.spec,
              role: writes ? 'coder' : 'researcher',
              llmBaseUrl: input.llmBaseUrl,
              runKey: input.runKey,
              ...(input.mcpUrl ? { mcpUrl: input.mcpUrl } : {}),
              ...(refs.dir ? { refsDir: refs.dir } : {}),
              ...(changeRequest ? { changeRequest } : {}),
              ...(input.noPullRequest ? { noPullRequest: true } : {}),
              ...(input.sessionId ? { sessionId: input.sessionId } : {}),
              maxSeconds: input.maxSeconds,
              signal,
            });
          });
          const gitRepo = await isGitDirectory(input.path);
          if (!writes && gitRepo) await assertUnchanged(input.path);
          return {
            summary: truncateHeadTail(run.summary, 2000),
            ...(writes ? await collectCoderResult(input, run, gitRepo, template) : { artifacts: [] }),
            ...(run.sessionId ? { sessionId: run.sessionId } : {}),
          };
        } finally {
          await spawnQuiet('chmod', ['-R', 'u+w', input.path]);
        }
      });
    },
  };
}

export const { prepareWorkspace, verifyWorkspace, runAgent, cleanupWorkspace, snapshotWorkspace } =
  createSandboxActivities();
