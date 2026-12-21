import { ApplicationFailure } from '@temporalio/activity';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { promisify } from 'node:util';
import { mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BRANCH_RE, DEFAULT_MAX_PATCH_BYTES, isRepoPath } from '@temporal-code-agent/core/config';
import type { PrepareInput, Prepared } from '@temporal-code-agent/core/config';
import { restoreWorkspaceSnapshot, type RestoreWorkspaceSnapshotOptions } from './snapshot';

const run = promisify(execFile);
export const ROOT = process.env.WORKSPACE_ROOT ?? '/workspace';

// No credentials, no prompts: the sandbox only reads public repositories.
const GIT_ENV = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: process.env.HOME ?? '/tmp',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
};

const KEY = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_MIRROR_KEY_PREFIX = 160;
const MAX_REF_FLAT_LEN = 200;
const MAX_REF_PREFIX_LEN = 180;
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

/**
 * Builds a filesystem-safe directory name under `refs/<workspaceKey>/<taskId>/`
 * for a reference repository. Keeps `owner__name` for normal lengths and caps
 * over-long multi-segment paths with a SHA-256 suffix so `<dir>.branch` and
 * `<dir>.bundle` never exceed Linux's 255-byte filename limit.
 */
export function referenceRepoDirName(repo: string): string {
  const flat = repo.replace(/\//g, '__');
  if (flat.length <= MAX_REF_FLAT_LEN) return flat;
  const digest = createHash('sha256').update(repo).digest('hex').slice(0, 16);
  return `${flat.slice(0, MAX_REF_PREFIX_LEN)}-${digest}`;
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

const git = (cwd: string, ...args: string[]) => run('git', args, { cwd, env: GIT_ENV, maxBuffer: 16 << 20 });
export const lockFile = (workspaceKey: string) => join(ROOT, 'locks', `${workspaceKey}.lock`);

export async function isGitDirectory(dir: string): Promise<boolean> {
  try {
    const out = await git(dir, 'rev-parse', '--is-inside-work-tree');
    return out.stdout.trim() === 'true';
  } catch {
    return false;
  }
}

async function maybeDownloadAndRestoreSnapshot(
  path: string,
  input: Pick<PrepareInput, 'snapshotUrl' | 'runKey'>,
  restoreOptions?: Pick<RestoreWorkspaceSnapshotOptions, 'importSession' | 'sessionOptions'>,
): Promise<{ opencodeSessionId?: string }> {
  if (!input.snapshotUrl) return {};
  const response = await fetch(input.snapshotUrl, {
    headers: { authorization: `Bearer ${input.runKey ?? ''}` },
    signal: AbortSignal.timeout(60_000),
  });
  if (response.status === 404) return {};
  if (!response.ok) {
    throw new Error(`snapshot download failed: ${response.status} ${(await response.text()).slice(0, 200)}`);
  }
  const archive = Buffer.from(await response.arrayBuffer());
  const restored = await restoreWorkspaceSnapshot({
    workdir: path,
    archive,
    ...restoreOptions,
  });
  return restored.opencodeSessionId ? { opencodeSessionId: restored.opencodeSessionId } : {};
}

/**
 * Provisions an empty scratch workspace (`sessions/<workspaceKey>/<taskId>`).
 * Optionally restores a previously captured snapshot (files + OpenCode session).
 */
export async function prepareScratch(
  input: Pick<PrepareInput, 'workspaceKey' | 'taskId' | 'workspaceId' | 'snapshotUrl' | 'runKey'>,
  restoreOptions?: Pick<RestoreWorkspaceSnapshotOptions, 'importSession' | 'sessionOptions'>,
): Promise<Prepared> {
  checkWorkspaceKeys(input);
  const path = join(ROOT, 'sessions', input.workspaceKey, input.taskId);
  await mkdirp('locks');
  await mkdirp('sessions', input.workspaceKey);
  await run('chmod', ['-R', 'u+w', path]).catch(() => {});
  await rm(path, { recursive: true, force: true });
  await mkdir(path, { recursive: true });
  await writeFile(
    join(ROOT, 'sessions', input.workspaceKey, `${input.taskId}.source.json`),
    JSON.stringify({ kind: 'scratch', ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}) }),
  );
  const restored = await maybeDownloadAndRestoreSnapshot(path, input, restoreOptions);
  return { path, sha: '', ...restored };
}

/** One bare mirror per repo, one detached worktree per task (or an empty scratch workspace). */
export async function prepare(
  input: PrepareInput,
  restoreOptions?: Pick<RestoreWorkspaceSnapshotOptions, 'importSession' | 'sessionOptions'>,
): Promise<Prepared> {
  if (input.scratch && !input.repo) {
    return prepareScratch(input, restoreOptions);
  }
  const { owner, name } = check(input);
  const repo = input.repo!;
  if (!input.bundleUrl && !isRepoPath(repo, 2)) {
    throw new Error('multi-segment repository paths require bundleUrl');
  }
  const branch = checkoutRef(input);
  const mirrorKey = repoMirrorKey(repo);
  const mirror = join(ROOT, 'mirrors', `${mirrorKey}.git`);
  const path = join(ROOT, 'sessions', input.workspaceKey, input.taskId);
  await mkdirp('mirrors');
  await mkdirp('locks');
  await mkdirp('sessions', input.workspaceKey);

  // Concurrent tasks on one repo wait for each other while the mirror updates.
  await withLock(join(ROOT, 'locks', `mirror-${mirrorKey}.lock`), async () => {
    const exists = await stat(mirror).then(() => true, () => false);
    if (input.bundleUrl) {
      // Private repo: the orchestrator holds the credential and hands over one branch as a bundle.
      const response = await fetch(input.bundleUrl, { headers: { authorization: `Bearer ${input.runKey ?? ''}` } });
      if (!response.ok) throw new Error(`bundle download failed: ${response.status} ${(await response.text()).slice(0, 200)}`);
      const file = join(ROOT, 'locks', `${input.taskId}.bundle`);
      await writeFile(file, Buffer.from(await response.arrayBuffer()));
      try {
        if (!exists) await run('git', ['init', '--bare', '--quiet', mirror], { env: GIT_ENV });
        const refspecs = [`refs/heads/${branch}:refs/heads/${branch}`];
        const listed = await run('git', ['bundle', 'list-heads', file], { env: GIT_ENV }).catch(() => ({ stdout: '' }));
        for (const line of listed.stdout.split('\n')) {
          const ref = line.trim().split(/\s+/)[1];
          if (ref && ref.startsWith('refs/code-agent-base/')) {
            refspecs.push(`+${ref}:${ref}`);
          }
        }
        await git(mirror, 'fetch', '--quiet', '--force', file, ...refspecs);
      } finally {
        await rm(file, { force: true });
      }
    } else if (!exists) {
      await run('git', ['clone', '--mirror', '--quiet', `https://github.com/${owner}/${name}.git`, mirror], { env: GIT_ENV });
    } else {
      await git(mirror, 'remote', 'update', '--prune');
    }
    await git(mirror, 'worktree', 'prune');
    // Only a retry of this very task finds a leftover here; its files may be read-only.
    await run('chmod', ['-R', 'u+w', path]).catch(() => {});
    await rm(path, { recursive: true, force: true });
    await git(mirror, 'worktree', 'add', '--detach', path, `refs/heads/${branch}`);
  });
  await writeFile(
    join(ROOT, 'sessions', input.workspaceKey, `${input.taskId}.source.json`),
    JSON.stringify({ repo, branch, ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}) }),
  );
  const restored = await maybeDownloadAndRestoreSnapshot(path, input, restoreOptions);
  const sha = (await git(path, 'rev-parse', 'HEAD')).stdout.trim();
  return { path, sha, ...restored };
}

export type ReferenceSync = {
  /** True when GET /repos returned 200. False when the feature is off or the list could not be read. */
  enabled: boolean;
  dir?: string;
  checkedOut: string[];
};

type ListedRepo = { repo?: unknown; branch?: unknown; bundleUrl?: unknown };

/**
 * Check out the run's granted repositories under `refs/<workspaceKey>/<taskId>`,
 * outside the worktree. One failed download is logged and skipped.
 * A 404 means repository access is off.
 */
export async function syncReferenceRepos(input: {
  workspaceKey: string;
  taskId: string;
  llmBaseUrl: string;
  runKey: string;
}): Promise<ReferenceSync> {
  const base = input.llmBaseUrl.replace(/\/v1\/?$/, '');
  let response: Response;
  try {
    response = await fetch(`${base}/repos`, {
      headers: { authorization: `Bearer ${input.runKey}` },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    console.error('reference repo list failed', error instanceof Error ? error.message : error);
    return { enabled: false, checkedOut: [] };
  }
  if (response.status === 404) return { enabled: false, checkedOut: [] };
  if (!response.ok) {
    console.error(`reference repo list failed: ${response.status}`);
    return { enabled: false, checkedOut: [] };
  }
  let body: { repos?: ListedRepo[] };
  try {
    body = (await response.json()) as { repos?: ListedRepo[] };
  } catch (error) {
    console.error('reference repo list failed', error instanceof Error ? error.message : error);
    return { enabled: false, checkedOut: [] };
  }
  const dir = join(ROOT, 'refs', input.workspaceKey, input.taskId);
  await mkdir(dir, { recursive: true });
  const sourceRepo = await readSourceRepo(input.workspaceKey, input.taskId);
  const checkedOut: string[] = [];
  const repos = Array.isArray(body.repos) ? body.repos : [];
  for (const item of repos) {
    if (typeof item?.repo !== 'string' || typeof item.branch !== 'string' || typeof item.bundleUrl !== 'string') {
      continue;
    }
    if (sourceRepo && item.repo === sourceRepo) continue;
    if (!isRepoPath(item.repo)) continue;
    const safe = referenceRepoDirName(item.repo);
    const dest = join(dir, safe);
    const marker = join(dir, `${safe}.branch`);
    try {
      const current = await readFile(marker, 'utf8').catch(() => '');
      const present = await stat(dest).then(() => true, () => false);
      if (present && current.trim() === item.branch) {
        checkedOut.push(item.repo);
        continue;
      }
      await checkoutReference(dest, marker, item.bundleUrl, item.branch, input.runKey);
      checkedOut.push(item.repo);
    } catch (error) {
      console.error(
        `reference repo ${item.repo} skipped`,
        error instanceof Error ? error.message : error,
      );
      await run('chmod', ['-R', 'u+w', dest]).catch(() => {});
      await rm(dest, { recursive: true, force: true }).catch(() => {});
      await rm(marker, { force: true }).catch(() => {});
    }
  }
  return { enabled: true, dir, checkedOut };
}

async function readSourceRepo(workspaceKey: string, taskId: string): Promise<string | undefined> {
  try {
    const raw = await readFile(join(ROOT, 'sessions', workspaceKey, `${taskId}.source.json`), 'utf8');
    const parsed = JSON.parse(raw) as { repo?: unknown };
    return typeof parsed.repo === 'string' ? parsed.repo : undefined;
  } catch {
    return undefined;
  }
}

async function checkoutReference(dest: string, marker: string, bundleUrl: string, branch: string, runKey: string) {
  if (!BRANCH_RE.test(branch) || branch.includes('..')) throw new Error('bad branch');
  await run('chmod', ['-R', 'u+w', dest]).catch(() => {});
  await rm(dest, { recursive: true, force: true });
  const response = await fetch(bundleUrl, {
    headers: { authorization: `Bearer ${runKey}` },
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    throw new Error(`bundle download failed: ${response.status}`);
  }
  const file = `${dest}.bundle`;
  try {
    await writeFile(file, Buffer.from(await response.arrayBuffer()));
    // A bundle of one branch has that ref and may have no HEAD. --branch checks it out, then detach.
    await run('git', ['clone', '--quiet', '--branch', branch, file, dest], { env: GIT_ENV });
    await git(dest, 'checkout', '--quiet', '--detach', 'HEAD');
    await writeFile(marker, `${branch}\n`);
    await run('chmod', ['-R', 'a-w', dest]);
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

/**
 * Runs `fn` while holding an flock; others with the same file queue up.
 * When `signal` aborts while waiting to acquire the lock, kills the `flock`
 * waiter immediately and rejects without leaking a lock holder.
 */
export async function withLock<T>(file: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    throw ApplicationFailure.retryable('aborted while waiting for workspace lock', 'SandboxShutdown');
  }
  // `flock FILE sh -c 'echo held; read'` holds the lock until we close its stdin.
  const holder = spawn('flock', [file, 'sh', '-c', 'echo held; read _'], { stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
        holder.removeListener('error', onError);
        holder.removeListener('exit', onExit);
        holder.stdout.removeListener('data', onData);
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onExit = (code: number | null) => {
        cleanup();
        reject(new Error(`flock exited ${code}`));
      };
      const onData = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        holder.kill('SIGTERM');
        reject(ApplicationFailure.retryable('aborted while waiting for workspace lock', 'SandboxShutdown'));
      };
      holder.once('error', onError);
      holder.once('exit', onExit);
      holder.stdout.once('data', onData);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  } catch (error) {
    holder.kill('SIGTERM');
    throw error;
  }
  try {
    return await fn();
  } finally {
    const exited = new Promise<void>(resolve => {
      if (holder.exitCode !== null || holder.killed) {
        resolve();
        return;
      }
      holder.once('exit', () => resolve());
    });
    holder.stdin.end('\n');
    const killTimer = setTimeout(() => {
      if (holder.exitCode === null) holder.kill('SIGTERM');
    }, 2_000);
    if (typeof killTimer.unref === 'function') killTimer.unref();
    await exited;
    clearTimeout(killTimer);
  }
}

/**
 * Removes a task's worktree directory, source metadata, and reference repo
 * directory (if present). Safe to call on cancellation or retry cleanup.
 */
export async function cleanupWorktree(worktreePath: string): Promise<void> {
  const safeSessionsRoot = join(ROOT, 'sessions');
  const resolved = join(worktreePath);
  if (!resolved.startsWith(`${safeSessionsRoot}/`)) {
    return;
  }
  const rel = resolved.slice(safeSessionsRoot.length + 1);
  const parts = rel.split('/');
  if (parts.length !== 2 || !KEY.test(parts[0]) || !KEY.test(parts[1])) {
    return;
  }
  const [workspaceKey, taskId] = parts;
  await run('chmod', ['-R', 'u+w', resolved]).catch(() => {});
  await rm(resolved, { recursive: true, force: true }).catch(() => {});
  await rm(join(safeSessionsRoot, workspaceKey, `${taskId}.source.json`), { force: true }).catch(() => {});
  const refsDir = join(ROOT, 'refs', workspaceKey, taskId);
  await run('chmod', ['-R', 'u+w', refsDir]).catch(() => {});
  await rm(refsDir, { recursive: true, force: true }).catch(() => {});
}

export type WrittenPatch = {
  filePath: string;
  bytes: number;
  sha256: string;
};

/** Question file the coder writes when it needs a human; kept out of the patch. */
const QUESTION_PATH = '.code-agent/question.md';
/** Candidate learnings the coder may write; kept out of the patch. */
const MEMORY_PATH = '.code-agent/memory.md';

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
  await git(worktreePath, 'add', '-A', '--', '.', `:(exclude)${QUESTION_PATH}`, `:(exclude)${MEMORY_PATH}`);
  await git(worktreePath, 'reset', '-q', 'HEAD', '--', QUESTION_PATH).catch(() => undefined);
  await git(worktreePath, 'reset', '-q', 'HEAD', '--', MEMORY_PATH).catch(() => undefined);
  const hash = createHash('sha256');
  const out = createWriteStream(patchPath);
  let bytes = 0;
  let hasNonWhitespace = false;
  let overflow = false;
  let stderr = '';

  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('git', ['diff', '--cached', '--binary', '--no-color', 'HEAD'], {
        cwd: worktreePath,
        env: GIT_ENV,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stderr.on('data', d => {
        stderr += d;
      });
      child.stdout.on('data', (chunk: Buffer) => {
        if (overflow) return;
        bytes += chunk.byteLength;
        if (bytes > maxBytes) {
          overflow = true;
          child.kill('SIGKILL');
          return;
        }
        if (!hasNonWhitespace && chunk.toString('utf8').trim().length > 0) {
          hasNonWhitespace = true;
        }
        hash.update(chunk);
        out.write(chunk);
      });
      child.on('error', err => {
        out.destroy();
        reject(err);
      });
      out.on('error', reject);
      child.on('close', code => {
        out.end(() => {
          if (overflow) {
            reject(new Error(`patch is larger than ${maxBytes} bytes`));
          } else if (code !== 0) {
            reject(new Error(`git diff failed (${code}): ${stderr.trim().slice(-500)}`));
          } else {
            resolve();
          }
        });
      });
    });

    if (!hasNonWhitespace || bytes === 0) {
      await rm(patchPath, { force: true });
      return undefined;
    }
    return { filePath: patchPath, bytes, sha256: hash.digest('hex') };
  } catch (error) {
    await rm(patchPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function changedFiles(path: string): Promise<string[]> {
  const out = await git(path, 'status', '--porcelain', '--untracked-files=all');
  return out.stdout.split('\n').filter(Boolean);
}

async function removeTree(dir: string) {
  await run('chmod', ['u+w', dirname(dir)]).catch(() => {});
  await run('chmod', ['-R', 'u+w', dir]).catch(() => {});
  await rm(dir, { recursive: true, force: true });
}

/**
 * Removes idle task worktrees (`sessions/<workspaceKey>/<taskId>`) based on
 * each task directory's own mtime rather than the parent `<workspaceKey>`
 * directory mtime, so old tasks under a frequently used `workspaceKey` are
 * reclaimed. Also removes matching `<taskId>.source.json` metadata, matching
 * and orphaned `refs/<workspaceKey>/<taskId>` directories, empty parent
 * directories, and prunes stale git worktree records from mirrors.
 */
export async function collectGarbage(maxAgeMs = 24 * 3600_000, now = Date.now()): Promise<string[]> {
  const removed: string[] = [];
  const sessions = join(ROOT, 'sessions');
  const liveTasksByKey = new Map<string, Set<string>>();
  const sessionKeys = await readdir(sessions).catch(() => [] as string[]);

  for (const key of sessionKeys) {
    const keyDir = join(sessions, key);
    const keyStat = await stat(keyDir).catch(() => undefined);
    if (!keyStat?.isDirectory()) continue;

    const entries = await readdir(keyDir, { withFileTypes: true }).catch(() => []);
    const liveTasks = new Set<string>();

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const taskDir = join(keyDir, entry.name);
      const taskStat = await stat(taskDir).catch(() => undefined);
      if (!taskStat) continue;
      if (now - taskStat.mtimeMs >= maxAgeMs) {
        await removeTree(taskDir);
        await rm(join(keyDir, `${entry.name}.source.json`), { force: true }).catch(() => {});
        await removeTree(join(ROOT, 'refs', key, entry.name));
        removed.push(`${key}/${entry.name}`);
      } else {
        liveTasks.add(entry.name);
      }
    }

    // Remove orphaned metadata files (such as `<taskId>.source.json`) whose task directory is gone.
    for (const entry of entries) {
      if (entry.isDirectory()) continue;
      if (entry.name.endsWith('.source.json')) {
        const taskId = entry.name.slice(0, -'.source.json'.length);
        if (!liveTasks.has(taskId)) {
          await rm(join(keyDir, entry.name), { force: true }).catch(() => {});
        }
      }
    }

    const remaining = await readdir(keyDir).catch(() => [] as string[]);
    if (remaining.length === 0) {
      await removeTree(keyDir);
      await removeTree(join(ROOT, 'refs', key));
    } else {
      liveTasksByKey.set(key, liveTasks);
    }
  }

  for (const key of await readdir(join(ROOT, 'refs')).catch(() => [] as string[])) {
    const refsKeyDir = join(ROOT, 'refs', key);
    const liveTasks = liveTasksByKey.get(key);
    if (!liveTasks) {
      await removeTree(refsKeyDir);
      continue;
    }
    const refEntries = await readdir(refsKeyDir, { withFileTypes: true }).catch(() => []);
    for (const entry of refEntries) {
      if (!liveTasks.has(entry.name)) {
        await removeTree(join(refsKeyDir, entry.name));
      }
    }
    const remainingRefs = await readdir(refsKeyDir).catch(() => [] as string[]);
    if (remainingRefs.length === 0) {
      await removeTree(refsKeyDir);
    }
  }

  for (const mirror of await readdir(join(ROOT, 'mirrors')).catch(() => [] as string[])) {
    await git(join(ROOT, 'mirrors', mirror), 'worktree', 'prune').catch(() => {});
  }
  return removed;
}

export const touch = (path: string) => utimes(path, new Date(), new Date());
