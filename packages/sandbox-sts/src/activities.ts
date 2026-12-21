import { ApplicationFailure, Context } from '@temporalio/activity';
import { spawn } from 'node:child_process';
import { chmod, readFile, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  MAX_MEMORY_CANDIDATE_CHARS,
  MAX_QUESTION_CHARS,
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
import type { AgentRunner } from '@temporal-code-agent/core/agentRunner';
import { createAgentRunner } from './openCodeRunner';
import { packWorkspaceSnapshot } from './snapshot';
import { runVerify } from './verify';
import {
  changedFiles,
  cleanupWorktree,
  isGitDirectory,
  lockFile,
  prepare,
  syncReferenceRepos,
  touch,
  withLock,
  writePatchFile,
  type WrittenPatch,
} from './workspace';

const DEFAULT_HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS ?? 30_000);
const QUESTION_REL = '.code-agent/question.md';
const MEMORY_REL = '.code-agent/memory.md';

async function readAndDeleteSidecar(workdir: string, rel: string, maxChars: number): Promise<string | undefined> {
  const file = join(workdir, rel);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  await rm(file, { force: true }).catch(() => {});
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return truncateHeadTail(trimmed, maxChars);
}

async function readAndDeleteQuestion(workdir: string): Promise<string | undefined> {
  return readAndDeleteSidecar(workdir, QUESTION_REL, MAX_QUESTION_CHARS);
}

async function readAndDeleteMemory(workdir: string): Promise<string | undefined> {
  return readAndDeleteSidecar(workdir, MEMORY_REL, MAX_MEMORY_CANDIDATE_CHARS);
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

async function uploadPatchFile(input: RunAgentInput, patch: WrittenPatch): Promise<PatchRef> {
  const response = await fetch(`${input.llmBaseUrl.replace(/\/v1\/?$/, '')}/patches`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      authorization: `Bearer ${input.runKey}`,
    },
    body: await readFile(patch.filePath),
  });
  if (!response.ok) {
    throw new Error(
      `patch upload failed: ${response.status} ${truncateHeadTail((await response.text()).trim(), 300)}`,
    );
  }
  const ref = (await response.json()) as PatchRef;
  if (ref.bytes !== patch.bytes || ref.sha256 !== patch.sha256) {
    throw new Error('uploaded patch metadata mismatch');
  }
  return ref;
}

async function uploadSnapshotArchive(
  input: SnapshotWorkspaceInput,
  archive: Buffer,
): Promise<PatchRef> {
  const response = await fetch(input.snapshotUploadUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/gzip',
      authorization: `Bearer ${input.runKey}`,
      'x-workspace-lease-id': input.leaseId,
    },
    body: new Uint8Array(archive),
  });
  if (!response.ok) {
    const rawText = (await response.text()).trim();
    let code: string | undefined;
    let message = rawText;
    try {
      const parsed = JSON.parse(rawText) as { error?: { code?: unknown; message?: unknown } };
      if (typeof parsed?.error?.code === 'string') code = parsed.error.code;
      if (typeof parsed?.error?.message === 'string') message = parsed.error.message;
    } catch {
      // keep raw text
    }
    if (response.status === 413 || code === 'snapshot_too_large') {
      throw ApplicationFailure.nonRetryable(
        truncateHeadTail(message || 'workspace snapshot exceeds size limit', 300),
        'snapshot_too_large',
      );
    }
    if (code && code.startsWith('workspace_')) {
      throw ApplicationFailure.nonRetryable(truncateHeadTail(message, 300), code);
    }
    throw new Error(`workspace snapshot upload failed: ${response.status} ${truncateHeadTail(message, 300)}`);
  }
  return (await response.json()) as PatchRef;
}

/**
 * Starts the periodic Temporal activity heartbeat, the immediate `queued` beat,
 * and (when a workspace lease is attached) a periodic HTTP lease heartbeat to
 * the orchestrator proxy so long activities never lose their workspace lease.
 * Caller clears it in `finally`.
 */
function startHeartbeat(
  context: ActivityContextLike | undefined,
  phase: string,
  everyMs: number,
  workspaceLease?: WorkspaceActivityLease,
) {
  let timer: ReturnType<typeof setInterval> | undefined;
  if (context) {
    timer = setInterval(() => context.heartbeat(phase), everyMs);
    if (typeof timer.unref === 'function') timer.unref();
    context.heartbeat('queued');
  }

  let leaseTimer: ReturnType<typeof setInterval> | undefined;
  let leaseController: AbortController | undefined;
  if (workspaceLease?.heartbeatUrl && workspaceLease.leaseId && workspaceLease.runKey) {
    leaseController = new AbortController();
    const leaseEveryMs = Math.max(50, workspaceLease.intervalMs || everyMs);
    const sendLeaseBeat = () => {
      void fetch(workspaceLease.heartbeatUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${workspaceLease.runKey}`,
          'x-workspace-lease-id': workspaceLease.leaseId,
        },
        signal: leaseController?.signal,
      }).catch(() => {});
    };
    leaseTimer = setInterval(sendLeaseBeat, leaseEveryMs);
    if (typeof leaseTimer.unref === 'function') leaseTimer.unref();
  }

  return () => {
    if (timer) clearInterval(timer);
    if (leaseTimer) clearInterval(leaseTimer);
    leaseController?.abort();
  };
}

function spawnQuiet(cmd: string, args: string[]) {
  return new Promise<void>(resolve => spawn(cmd, args, { stdio: 'ignore' }).on('close', () => resolve()));
}

/**
 * Factory for sandbox Temporal activities parameterized by `AgentRunner`,
 * keeping workspace locking, read-only permissions, heartbeats, patch
 * upload, and chain-end snapshots independent of the underlying coding agent.
 */
export function createSandboxActivities(deps: SandboxActivitiesDeps = {}) {
  const getRunner = () => deps.runner ?? createAgentRunner();
  const heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const getContext = deps.getContext ?? (() => Context.current());
  const resolveLockFile = deps.lockFilePath ?? lockFile;

  return {
    async prepareWorkspace(input: PrepareInput): Promise<Prepared> {
      let context: ActivityContextLike | undefined;
      try {
        context = getContext();
      } catch {
        context = undefined;
      }
      const stopHeartbeat = startHeartbeat(context, 'preparing', heartbeatMs, input.workspaceLease);
      try {
        return await prepare(input);
      } catch (error) {
        if (isWorkspaceError(error)) {
          throw ApplicationFailure.nonRetryable(error.message, error.code);
        }
        throw error;
      } finally {
        stopHeartbeat();
      }
    },

    async cleanupWorkspace(input: { path: string }): Promise<void> {
      await cleanupWorktree(input.path);
    },

    async snapshotWorkspace(input: SnapshotWorkspaceInput): Promise<SnapshotWorkspaceResult> {
      const context = getContext();
      const stopHeartbeat = startHeartbeat(context, 'snapshotting', heartbeatMs, input.workspaceLease);
      try {
        await ensureWorktreeExists(input.path);
        const packed = await withLock(
          resolveLockFile(input.workspaceKey),
          () =>
            packWorkspaceSnapshot({
              workdir: input.path,
              sessionId: input.sessionId,
              repo: input.repo,
              baseBranch: input.baseBranch,
              maxBytes: input.maxBytes ?? parseSnapshotMaxBytes(process.env),
              ...(deps.exportSession ? { exportSession: deps.exportSession } : {}),
            }),
          context.cancellationSignal,
        );
        const patchRef = await uploadSnapshotArchive(input, packed.archive);
        return {
          patchRef,
          kind: packed.envelope.kind,
          ...(packed.envelope.repo ? { repo: packed.envelope.repo } : {}),
          ...(packed.envelope.baseBranch ? { baseBranch: packed.envelope.baseBranch } : {}),
          ...(packed.envelope.baseCommit ? { baseCommit: packed.envelope.baseCommit } : {}),
          ...(packed.envelope.opencodeSession?.sessionId
            ? { opencodeSessionId: packed.envelope.opencodeSession.sessionId }
            : {}),
          compression: 'gzip',
          createdAt: packed.envelope.createdAt,
        };
      } catch (error) {
        if (isWorkspaceError(error)) {
          throw ApplicationFailure.nonRetryable(error.message, error.code);
        }
        throw error;
      } finally {
        stopHeartbeat();
        await touch(input.path).catch(() => {});
      }
    },

    async verifyWorkspace(input: VerifyInput): Promise<VerifyResult> {
      const context = getContext();
      const stopHeartbeat = startHeartbeat(context, 'verifying', heartbeatMs, input.workspaceLease);
      try {
        await ensureWorktreeExists(input.path);
        const result = await withLock(
          resolveLockFile(input.workspaceKey),
          () => runVerify(input, { signal: context.cancellationSignal }),
          context.cancellationSignal,
        );
        if (context.cancellationSignal.aborted) {
          throw ApplicationFailure.retryable('sandbox worker shutting down', 'SandboxShutdown');
        }
        return result;
      } finally {
        stopHeartbeat();
        await touch(input.path).catch(() => {});
      }
    },

    async runAgent(input: RunAgentInput): Promise<AgentResult> {
      const writes = input.role === 'coder';
      const context = getContext();
      const stopHeartbeat = startHeartbeat(context, 'running', heartbeatMs, input.workspaceLease);
      let chmodApplied = false;

      try {
        await ensureWorktreeExists(input.path);

        // Belt and braces for a read-only run: take write permission away from the files too.
        if (!writes) {
          await chmod(input.path, 0o555);
          await spawnQuiet('chmod', ['-R', 'a-w', input.path]);
          chmodApplied = true;
        }
        const runner = getRunner();
        // Same workspaceKey queues here: whoever holds the flock runs.
        const runResult = await withLock(
          resolveLockFile(input.workspaceKey),
          async () => {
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
              ...(refs.enabled && refs.dir ? { refsDir: refs.dir } : {}),
              ...(input.sessionId ? { sessionId: input.sessionId } : {}),
              maxSeconds: input.maxSeconds,
              signal: context.cancellationSignal,
            });
          },
          context.cancellationSignal,
        );
        const summary = truncateHeadTail(runResult.summary, 2000);
        const sessionMeta = runResult.sessionId ? { sessionId: runResult.sessionId } : {};
        const gitRepo = await isGitDirectory(input.path);
        if (writes) {
          const artifacts = runResult.bashLog.map(line => ({ name: 'bash', description: line }));
          const question = await readAndDeleteQuestion(input.path);
          const memoryCandidates = repoMemoryEnabled() ? await readAndDeleteMemory(input.path) : undefined;
          const extra = {
            ...(question ? { question } : {}),
            ...(memoryCandidates ? { memoryCandidates } : {}),
            ...sessionMeta,
          };
          if (!gitRepo) {
            return { summary, artifacts, ...extra };
          }
          const maxPatchBytes = parseMaxPatchBytes(process.env.MAX_PATCH_BYTES);
          const patchPath = `${input.path}.patch`;
          const written = await writePatchFile(input.path, patchPath, maxPatchBytes);
          if (!written) {
            return { summary, artifacts, ...extra };
          }
          try {
            const patchRef = await uploadPatchFile(input, written);
            return { summary, artifacts, patchRef, ...extra };
          } finally {
            await rm(written.filePath, { force: true }).catch(() => {});
          }
        }
        if (gitRepo) {
          const changed = await changedFiles(input.path);
          if (changed.length > 0) throw new Error(`a read-only run changed files: ${changed.slice(0, 5).join(', ')}`);
        }
        return { summary, artifacts: [], ...sessionMeta };
      } finally {
        stopHeartbeat();
        if (chmodApplied || writes) {
          await spawnQuiet('chmod', ['-R', 'u+w', input.path]);
        }
        await touch(input.path).catch(() => {});
      }
    },
  };
}

export const { prepareWorkspace, verifyWorkspace, runAgent, cleanupWorkspace, snapshotWorkspace } =
  createSandboxActivities();
