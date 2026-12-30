import { createHash } from 'node:crypto';
import { mkdir, open, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BRANCH_RE, DEFAULT_MAX_PATCH_BYTES, isRepoPath } from '@temporal-code-agent/core/config';
import type { PrepareInput, Prepared } from '@temporal-code-agent/core/config';
import { withLock } from './fileLock';
import { git, headCommit, removeTree, stageAll, stagedDiff } from './git';
import { getWithRunKey } from './orchestratorHttp';
import { KEY, ROOT, lockFile, refsDir, sessionDir, sourceFile } from './paths';
import { restoreWorkspaceSnapshot } from './snapshot';
import { heldConfigDir } from './projectConfig';

const MAX_MIRROR_KEY_PREFIX = 160;
const mkdirp = (...parts: string[]) => mkdir(join(ROOT, ...parts), { recursive: true });

/** Branch the sandbox worktree should check out (`checkoutBranch` in revise mode). */
export function checkoutRef(input: PrepareInput): string {
  return input.checkoutBranch ?? input.baseBranch ?? '';
}

function assertBranch(name: string, label: string) {
  if (!BRANCH_RE.test(name) || name.includes('..')) throw new Error(`bad ${label}`);
}

/**
 * Builds a filesystem-safe, collision-resistant key for mirror directories
 * (`mirrors/<key>.git`) and lock files (`locks/mirror-<key>.lock`).
 * Bounds the readable prefix and appends a 16-hex SHA-256 digest of the exact
 * `repo` string so long subgroup paths stay well under Linux's 255-byte
 * filename limit and `a__b/c` vs `a/b__c` never collide.
 */
export function repoMirrorKey(repo: string): string {
  const digest = createHash('sha256').update(repo).digest('hex').slice(0, 16);
  const prefix = repo.replace(/\//g, '__').slice(0, MAX_MIRROR_KEY_PREFIX);
  return `${prefix}-${digest}`;
}

export function checkWorkspaceKeys(input: Pick<PrepareInput, 'workspaceKey' | 'taskId'>) {
  if (!KEY.test(input.workspaceKey)) throw new Error('workspaceKey: lowercase letters, digits and "-" only');
  if (!KEY.test(input.taskId)) throw new Error('bad taskId');
}

export function check(input: PrepareInput) {
  checkWorkspaceKeys(input);
  if (!input.repo || !isRepoPath(input.repo)) {
    throw new Error('repo must look like owner/name or group/.../name');
  }
  if (!input.baseBranch) throw new Error('bad baseBranch');
  assertBranch(input.baseBranch, 'baseBranch');
  if (input.checkoutBranch !== undefined) assertBranch(input.checkoutBranch, 'checkoutBranch');
  const parts = input.repo.split('/');
  return { owner: parts.slice(0, -1).join('/'), name: parts[parts.length - 1] };
}

/** Records where the task directory came from, then restores its snapshot when there is one. */
async function finishPrepare(
  path: string,
  input: PrepareInput,
  source: Record<string, string>,
): Promise<{ opencodeSessionId?: string }> {
  await writeFile(
    sourceFile(input.workspaceKey, input.taskId),
    JSON.stringify({ ...source, ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}) }),
  );
  if (!input.snapshotUrl) return {};
  const response = await getWithRunKey(input.snapshotUrl, input.runKey, 60_000);
  if (response.status === 404) return {};
  if (!response.ok) {
    throw new Error(`snapshot download failed: ${response.status} ${(await response.text()).slice(0, 200)}`);
  }
  const archive = Buffer.from(await response.arrayBuffer());
  const { opencodeSessionId } = await restoreWorkspaceSnapshot({ workdir: path, archive });
  return opencodeSessionId ? { opencodeSessionId } : {};
}

/**
 * Provisions an empty scratch workspace (`sessions/<workspaceKey>/<taskId>`).
 * Optionally restores a previously captured snapshot (files + OpenCode session).
 */
async function prepareScratch(input: PrepareInput): Promise<Prepared> {
  checkWorkspaceKeys(input);
  const path = sessionDir(input.workspaceKey, input.taskId);
  await mkdirp('locks');
  await removeTree(path);
  await removeTree(heldConfigDir(path));
  await mkdir(path, { recursive: true });
  return { path, sha: '', ...(await finishPrepare(path, input, { kind: 'scratch' })) };
}

/**
 * Fetches one branch of a private repo into the mirror. The orchestrator holds
 * the credential and hands the branch over as a bundle.
 */
async function fetchBundle(mirror: string, input: PrepareInput, branch: string, mirrorExists: boolean): Promise<void> {
  const response = await getWithRunKey(input.bundleUrl!, input.runKey);
  if (!response.ok) throw new Error(`bundle download failed: ${response.status} ${(await response.text()).slice(0, 200)}`);
  const file = join(ROOT, 'locks', `${input.taskId}.bundle`);
  await writeFile(file, Buffer.from(await response.arrayBuffer()));
  try {
    if (!mirrorExists) await git(['init', '--bare', '--quiet', mirror]);
    const refspecs = [`refs/heads/${branch}:refs/heads/${branch}`];
    const listed = await git(['bundle', 'list-heads', file]).catch(() => '');
    for (const line of listed.split('\n')) {
      const ref = line.trim().split(/\s+/)[1];
      if (ref?.startsWith('refs/code-agent-base/')) refspecs.push(`+${ref}:${ref}`);
    }
    await git(['fetch', '--quiet', '--force', file, ...refspecs], { cwd: mirror });
  } finally {
    await rm(file, { force: true });
  }
}

/** One bare mirror per repo, one detached worktree per task (or an empty scratch workspace). */
export async function prepare(input: PrepareInput): Promise<Prepared> {
  if (input.scratch && !input.repo) return prepareScratch(input);
  const { owner, name } = check(input);
  const repo = input.repo!;
  if (!input.bundleUrl && !isRepoPath(repo, 2)) {
    throw new Error('multi-segment repository paths require bundleUrl');
  }
  const branch = checkoutRef(input);
  const mirrorKey = repoMirrorKey(repo);
  const mirror = join(ROOT, 'mirrors', `${mirrorKey}.git`);
  const path = sessionDir(input.workspaceKey, input.taskId);
  await mkdirp('mirrors');
  await mkdirp('locks');
  await mkdirp('sessions', input.workspaceKey);

  // Concurrent tasks on one repo wait for each other while the mirror updates.
  await withLock(lockFile(`mirror-${mirrorKey}`), async () => {
    const exists = await stat(mirror).then(() => true, () => false);
    if (input.bundleUrl) {
      await fetchBundle(mirror, input, branch, exists);
    } else if (!exists) {
      await git(['clone', '--mirror', '--quiet', `https://github.com/${owner}/${name}.git`, mirror]);
    } else {
      await git(['remote', 'update', '--prune'], { cwd: mirror });
    }
    await git(['worktree', 'prune'], { cwd: mirror });
    // Only a retry of this very task finds a leftover here; its files may be read-only.
    await removeTree(path);
    await removeTree(heldConfigDir(path));
    await git(['worktree', 'add', '--detach', path, `refs/heads/${branch}`], { cwd: mirror });
  });
  const restored = await finishPrepare(path, input, { repo, branch });
  return { path, sha: await headCommit(path), ...restored };
}

/**
 * Removes a task's worktree directory, source metadata, and reference repo
 * directory (if present). Safe to call on cancellation or retry cleanup.
 */
export async function cleanupWorktree(worktreePath: string): Promise<void> {
  const sessionsRoot = `${join(ROOT, 'sessions')}/`;
  const resolved = join(worktreePath);
  if (!resolved.startsWith(sessionsRoot)) return;
  const [workspaceKey, taskId, ...rest] = resolved.slice(sessionsRoot.length).split('/');
  if (rest.length > 0 || !KEY.test(workspaceKey) || !taskId || !KEY.test(taskId)) return;
  await removeTree(resolved).catch(() => {});
  await removeTree(heldConfigDir(resolved)).catch(() => {});
  await rm(sourceFile(workspaceKey, taskId), { force: true }).catch(() => {});
  await removeTree(refsDir(workspaceKey, taskId)).catch(() => {});
}

export type WrittenPatch = {
  filePath: string;
  bytes: number;
  sha256: string;
};

/**
 * Stages everything changed since the base commit and streams a binary-safe
 * patch to `patchPath`, computing its byte length and SHA-256 on the fly.
 * Returns `undefined` when nothing changed.
 */
export async function writePatchFile(
  worktreePath: string,
  patchPath: string,
  maxBytes = DEFAULT_MAX_PATCH_BYTES,
): Promise<WrittenPatch | undefined> {
  await stageAll({ cwd: worktreePath });
  const hash = createHash('sha256');
  let bytes = 0;
  let hasNonWhitespace = false;
  const out = await open(patchPath, 'w');
  try {
    for await (const chunk of stagedDiff({ cwd: worktreePath })) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw new Error(`patch is larger than ${maxBytes} bytes`);
      hasNonWhitespace ||= chunk.toString('utf8').trim().length > 0;
      hash.update(chunk);
      await out.writeFile(chunk);
    }
  } catch (error) {
    await rm(patchPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    await out.close();
  }
  if (!hasNonWhitespace) {
    await rm(patchPath, { force: true });
    return undefined;
  }
  return { filePath: patchPath, bytes, sha256: hash.digest('hex') };
}

export async function changedFiles(cwd: string): Promise<string[]> {
  const out = await git(['status', '--porcelain', '--untracked-files=all'], { cwd });
  return out.split('\n').filter(Boolean);
}

export const touch = (path: string) => utimes(path, new Date(), new Date());
