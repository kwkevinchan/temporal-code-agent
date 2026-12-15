import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { promisify } from 'node:util';
import { mkdir, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BRANCH_RE, DEFAULT_MAX_PATCH_BYTES, REPO_RE } from '@temporal-code-agent/core/config';
import type { PrepareInput, Prepared } from '@temporal-code-agent/core/config';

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
const mkdirp = (...parts: string[]) => mkdir(join(ROOT, ...parts), { recursive: true });

/** Branch the sandbox worktree should check out (`checkoutBranch` in revise mode). */
export function checkoutRef(input: PrepareInput): string {
  return input.checkoutBranch ?? input.baseBranch;
}

function assertBranch(name: string, label: string) {
  if (!BRANCH_RE.test(name) || name.includes('..')) throw new Error(`bad ${label}`);
}

export function check(input: PrepareInput) {
  if (!KEY.test(input.workspaceKey)) throw new Error('workspaceKey: lowercase letters, digits and "-" only');
  if (!KEY.test(input.taskId)) throw new Error('bad taskId');
  const repo = REPO_RE.exec(input.repo);
  if (!repo || repo[1] === '.' || repo[1] === '..' || repo[2] === '.' || repo[2] === '..') {
    throw new Error('repo must look like owner/name');
  }
  assertBranch(input.baseBranch, 'baseBranch');
  if (input.checkoutBranch !== undefined) assertBranch(input.checkoutBranch, 'checkoutBranch');
  return { owner: repo[1], name: repo[2] };
}

const git = (cwd: string, ...args: string[]) => run('git', args, { cwd, env: GIT_ENV, maxBuffer: 16 << 20 });
export const lockFile = (workspaceKey: string) => join(ROOT, 'locks', `${workspaceKey}.lock`);

/** One bare mirror per repo, one detached worktree per task. */
export async function prepare(input: PrepareInput): Promise<Prepared> {
  const { owner, name } = check(input);
  const branch = checkoutRef(input);
  const mirror = join(ROOT, 'mirrors', `${owner}__${name}.git`);
  const path = join(ROOT, 'sessions', input.workspaceKey, input.taskId);
  await mkdirp('mirrors');
  await mkdirp('locks');
  await mkdirp('sessions', input.workspaceKey);

  // Concurrent tasks on one repo wait for each other while the mirror updates.
  await withLock(join(ROOT, 'locks', `mirror-${owner}__${name}.lock`), async () => {
    const exists = await stat(mirror).then(() => true, () => false);
    if (input.bundleUrl) {
      // Private repo: the orchestrator holds the credential and hands over one branch as a bundle.
      const response = await fetch(input.bundleUrl, { headers: { authorization: `Bearer ${input.runKey ?? ''}` } });
      if (!response.ok) throw new Error(`bundle download failed: ${response.status} ${(await response.text()).slice(0, 200)}`);
      const file = join(ROOT, 'locks', `${input.taskId}.bundle`);
      await writeFile(file, Buffer.from(await response.arrayBuffer()));
      try {
        if (!exists) await run('git', ['init', '--bare', '--quiet', mirror], { env: GIT_ENV });
        await git(mirror, 'fetch', '--quiet', '--force', file, `refs/heads/${branch}:refs/heads/${branch}`);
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
  const sha = (await git(path, 'rev-parse', 'HEAD')).stdout.trim();
  return { path, sha };
}

/** Runs `fn` while holding an flock; others with the same file queue up. */
export async function withLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  // `flock FILE sh -c 'echo held; read'` holds the lock until we close its stdin.
  const holder = spawn('flock', [file, 'sh', '-c', 'echo held; read _'], { stdio: ['pipe', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    holder.once('error', reject);
    holder.stdout.once('data', () => resolve());
    holder.once('exit', code => reject(new Error(`flock exited ${code}`)));
  });
  try {
    return await fn();
  } finally {
    holder.removeAllListeners('exit');
    holder.stdin.end('\n');
  }
}

export type WrittenPatch = {
  filePath: string;
  bytes: number;
  sha256: string;
};

/** Question file the coder writes when it needs a human; kept out of the patch. */
const QUESTION_PATH = '.code-agent/question.md';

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
  await git(worktreePath, 'add', '-A', '--', '.', `:(exclude)${QUESTION_PATH}`);
  await git(worktreePath, 'reset', '-q', 'HEAD', '--', QUESTION_PATH).catch(() => undefined);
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

/** Removes sessions idle for `maxAgeMs`, then prunes the worktrees they left. */
export async function collectGarbage(maxAgeMs = 24 * 3600_000, now = Date.now()): Promise<string[]> {
  const removed: string[] = [];
  const sessions = join(ROOT, 'sessions');
  for (const key of await readdir(sessions).catch(() => [] as string[])) {
    const dir = join(sessions, key);
    const idle = now - (await stat(dir)).mtimeMs;
    if (idle < maxAgeMs) continue;
    await run('chmod', ['-R', 'u+w', dir]);
    await rm(dir, { recursive: true, force: true });
    removed.push(key);
  }
  for (const mirror of await readdir(join(ROOT, 'mirrors')).catch(() => [] as string[])) {
    await git(join(ROOT, 'mirrors', mirror), 'worktree', 'prune').catch(() => {});
  }
  return removed;
}

export const touch = (path: string) => utimes(path, new Date(), new Date());
