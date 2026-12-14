import { ApplicationFailure, Context } from '@temporalio/activity';
import { spawn } from 'node:child_process';
import { chmod, readdir, readFile, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import {
  parseMaxPatchBytes,
  type AgentResult,
  type PatchRef,
  type PrepareInput,
  type Prepared,
  type RunAgentInput,
  type VerifyInput,
  type VerifyResult,
} from '@temporal-code-agent/core/config';
import { truncateHeadTail } from '@temporal-code-agent/core/truncate';
import type { AgentRunner } from '@temporal-code-agent/core/agentRunner';
import { createAgentRunner } from './openCodeRunner';
import { runVerify } from './verify';
import { changedFiles, lockFile, prepare, touch, withLock, writePatchFile } from './workspace';

const DEFAULT_HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS ?? 30_000);

export type ActivityContextLike = {
  heartbeat: (details?: unknown) => void;
  cancellationSignal: AbortSignal;
};

export type SandboxActivitiesDeps = {
  runner?: AgentRunner;
  heartbeatMs?: number;
  getContext?: () => ActivityContextLike;
  lockFilePath?: (workspaceKey: string) => string;
};

async function uploadPatchFile(
  patchUploadUrl: string,
  runKey: string,
  filePath: string,
  expectedBytes: number,
  expectedSha256: string,
): Promise<PatchRef> {
  const bytes = await readFile(filePath);
  const response = await fetch(patchUploadUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      authorization: `Bearer ${runKey}`,
    },
    body: bytes,
  });
  if (!response.ok) {
    throw new Error(
      `patch upload failed: ${response.status} ${truncateHeadTail((await response.text()).trim(), 300)}`,
    );
  }
  const ref = (await response.json()) as PatchRef;
  if (ref.bytes !== expectedBytes || ref.sha256 !== expectedSha256) {
    throw new Error('uploaded patch metadata mismatch');
  }
  return ref;
}

function spawnQuiet(cmd: string, args: string[]) {
  return new Promise<void>(resolve => spawn(cmd, args, { stdio: 'ignore' }).on('close', () => resolve()));
}

/**
 * Factory for sandbox Temporal activities parameterized by `AgentRunner`,
 * keeping workspace locking, read-only permissions, heartbeats, and patch
 * upload independent of the underlying coding agent implementation.
 */
export function createSandboxActivities(deps: SandboxActivitiesDeps = {}) {
  const getRunner = () => deps.runner ?? createAgentRunner();
  const heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const getContext = deps.getContext ?? (() => Context.current());
  const resolveLockFile = deps.lockFilePath ?? lockFile;

  return {
    async prepareWorkspace(input: PrepareInput): Promise<Prepared> {
      return prepare(input);
    },

    async verifyWorkspace(input: VerifyInput): Promise<VerifyResult> {
      const context = getContext();
      const heartbeat = setInterval(() => context.heartbeat('verifying'), heartbeatMs);
      context.heartbeat('queued');
      try {
        const result = await withLock(resolveLockFile(input.workspaceKey), () =>
          runVerify(input, { signal: context.cancellationSignal }),
        );
        if (context.cancellationSignal.aborted) {
          throw ApplicationFailure.retryable('sandbox worker shutting down', 'SandboxShutdown');
        }
        return result;
      } finally {
        clearInterval(heartbeat);
        await touch(dirname(input.path)).catch(() => {});
      }
    },

    async runAgent(input: RunAgentInput): Promise<AgentResult> {
      if (input.subagentType === 'fixer') throw new Error('fixer is not built yet');
      const writes = input.subagentType === 'coder';
      const context = getContext();
      const heartbeat = setInterval(() => context.heartbeat('running'), heartbeatMs);
      context.heartbeat('queued');

      // Belt and braces for a read-only run: take write permission away from the files too.
      if (!writes) {
        await chmod(input.path, 0o555);
        await spawnQuiet('chmod', ['-R', 'a-w', input.path]);
      }
      try {
        const runner = getRunner();
        // Same workspaceKey queues here: whoever holds the flock runs.
        const runResult = await withLock(resolveLockFile(input.workspaceKey), () =>
          runner.run({
            workdir: input.path,
            spec: input.spec,
            role: writes ? 'coder' : 'researcher',
            llmBaseUrl: input.llmBaseUrl,
            runKey: input.runKey,
            maxSeconds: input.maxSeconds,
            signal: context.cancellationSignal,
          }),
        );
        const summary = truncateHeadTail(runResult.summary, 2000);
        if (writes) {
          const artifacts = runResult.bashLog.map(line => ({ name: 'bash', description: line }));
          const maxPatchBytes = parseMaxPatchBytes(process.env.MAX_PATCH_BYTES);
          const patchPath = `${input.path}.patch`;
          const written = await writePatchFile(input.path, patchPath, maxPatchBytes);
          if (!written) {
            return { summary, artifacts };
          }
          try {
            const uploadUrl = `${input.llmBaseUrl.replace(/\/v1\/?$/, '')}/patches`;
            const patchRef = await uploadPatchFile(
              uploadUrl,
              input.runKey,
              written.filePath,
              written.bytes,
              written.sha256,
            );
            return { summary, artifacts, patchRef };
          } finally {
            await rm(written.filePath, { force: true }).catch(() => {});
          }
        }
        const changed = await changedFiles(input.path);
        if (changed.length > 0) throw new Error(`a read-only run changed files: ${changed.slice(0, 5).join(', ')}`);
        return { summary, artifacts: [] };
      } finally {
        clearInterval(heartbeat);
        await spawnQuiet('chmod', ['-R', 'u+w', input.path]);
        await touch(dirname(input.path)).catch(() => {});
      }
    },

    async listTasks(workspaceKey: string): Promise<string[]> {
      return readdir(join(process.env.WORKSPACE_ROOT ?? '/workspace', 'sessions', workspaceKey)).catch(() => []);
    },
  };
}

const defaultActivities = createSandboxActivities();

export const prepareWorkspace = defaultActivities.prepareWorkspace;
export const verifyWorkspace = defaultActivities.verifyWorkspace;
export const runAgent = defaultActivities.runAgent;
export const listTasks = defaultActivities.listTasks;
