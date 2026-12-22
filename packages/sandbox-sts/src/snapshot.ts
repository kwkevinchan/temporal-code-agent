import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DEFAULT_MAX_PATCH_BYTES } from '@temporal-code-agent/core/config';
import { WorkspaceError, type WorkspaceSnapshotKind } from '@temporal-code-agent/core/workspaceTypes';
import {
  exportOpenCodeSession,
  importOpenCodeSession,
  type OpenCodeSessionOptions,
} from './opencodeSession';

const run = promisify(execFile);

const GIT_ENV = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: process.env.HOME ?? '/tmp',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
};

const QUESTION_PATH = '.code-agent/question.md';
const MEMORY_PATH = '.code-agent/memory.md';

const SCRATCH_SKIP_DIRS = new Set(['.git', 'node_modules']);
const SCRATCH_SKIP_REL = new Set([QUESTION_PATH, MEMORY_PATH]);

export type ScratchSnapshotFile = {
  /** POSIX-style relative path within the workspace root. */
  path: string;
  /** File permission mode bits (e.g. 0o644 or 0o755). */
  mode: number;
  contentBase64: string;
};

export type WorkspaceSnapshotEnvelope = {
  version: 1;
  kind: WorkspaceSnapshotKind;
  repo?: string;
  baseBranch?: string;
  baseCommit?: string;
  /** Base64-encoded binary git diff from HEAD (includes untracked files, excludes .gitignore & sidecars). */
  diffBase64?: string;
  /** Captured non-ignored files for scratch workspaces that are not git repositories. */
  files?: ScratchSnapshotFile[];
  opencodeSession?: {
    sessionId: string;
    exportJson: string;
  };
  createdAt: number;
};

export type PackWorkspaceSnapshotOptions = {
  workdir: string;
  sessionId?: string;
  repo?: string;
  baseBranch?: string;
  maxBytes?: number;
  /** Injectable OpenCode session export function for testing. */
  exportSession?: (sessionId: string, opts?: OpenCodeSessionOptions) => Promise<string>;
  sessionOptions?: OpenCodeSessionOptions;
  now?: () => number;
};

export type PackedWorkspaceSnapshot = {
  archive: Buffer;
  envelope: WorkspaceSnapshotEnvelope;
};

export type RestoreWorkspaceSnapshotOptions = {
  workdir: string;
  archive: Buffer;
  /** Injectable OpenCode session import function for testing. */
  importSession?: (exportJson: string, opts?: OpenCodeSessionOptions) => Promise<string>;
  sessionOptions?: OpenCodeSessionOptions;
};

export type RestoredWorkspaceSnapshot = {
  kind: WorkspaceSnapshotKind;
  repo?: string;
  baseBranch?: string;
  baseCommit?: string;
  /** Restored OpenCode session id (pass to `opencode run -s <sessionId>`, never `--continue`). */
  opencodeSessionId?: string;
  restoredFiles: number;
  appliedDiff: boolean;
};

async function isGitWorkTree(workdir: string): Promise<boolean> {
  try {
    const out = await run('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: workdir,
      env: GIT_ENV,
    });
    return out.stdout.trim() === 'true';
  } catch {
    return false;
  }
}

async function resolveGitDir(workdir: string): Promise<string> {
  const out = await run('git', ['rev-parse', '--git-dir'], { cwd: workdir, env: GIT_ENV });
  const raw = out.stdout.trim();
  return isAbsolute(raw) ? raw : resolve(workdir, raw);
}

/**
 * Captures a binary git diff against HEAD including untracked files while
 * respecting `.gitignore` and without mutating the worktree's real git index.
 */
async function captureGitDiff(workdir: string): Promise<{ baseCommit: string; diff: Buffer }> {
  const head = (await run('git', ['rev-parse', 'HEAD'], { cwd: workdir, env: GIT_ENV })).stdout.trim();
  const gitDir = await resolveGitDir(workdir);
  const realIndex = join(gitDir, 'index');
  const tmpIndex = join(tmpdir(), `ws-snap-index-${randomBytes(8).toString('hex')}`);

  try {
    const realStat = await stat(realIndex).catch(() => undefined);
    if (realStat) {
      await copyFile(realIndex, tmpIndex);
      await utimes(tmpIndex, realStat.atime, realStat.mtime);
    }
    const env = { ...GIT_ENV, GIT_INDEX_FILE: tmpIndex };
    await run(
      'git',
      ['add', '-A', '--', '.', `:(exclude)${QUESTION_PATH}`, `:(exclude)${MEMORY_PATH}`],
      { cwd: workdir, env, maxBuffer: 16 << 20 },
    );
    await run('git', ['reset', '-q', 'HEAD', '--', QUESTION_PATH], { cwd: workdir, env }).catch(() => {});
    await run('git', ['reset', '-q', 'HEAD', '--', MEMORY_PATH], { cwd: workdir, env }).catch(() => {});

    const chunks: Buffer[] = [];
    let stderr = '';
    await new Promise<void>((resolveDiff, rejectDiff) => {
      const child = spawn('git', ['diff', '--cached', '--binary', '--no-color', 'HEAD'], {
        cwd: workdir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.stderr.on('data', d => {
        stderr += d;
      });
      child.on('error', rejectDiff);
      child.on('close', code => {
        if (code !== 0) {
          rejectDiff(new Error(`git diff failed (${code}): ${stderr.trim().slice(-400)}`));
        } else {
          resolveDiff();
        }
      });
    });
    return { baseCommit: head, diff: Buffer.concat(chunks) };
  } finally {
    await rm(tmpIndex, { force: true }).catch(() => {});
  }
}

/**
 * Parses simple root `.gitignore` patterns for non-git scratch workspaces so
 * build outputs / ignored files stay out of scratch snapshots too.
 */
async function loadScratchIgnoreMatcher(workdir: string): Promise<(relPosix: string, isDir: boolean) => boolean> {
  const raw = await readFile(join(workdir, '.gitignore'), 'utf8').catch(() => '');
  const patterns: Array<{ regex: RegExp; dirOnly: boolean; anchored: boolean }> = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
    const dirOnly = trimmed.endsWith('/');
    const cleaned = dirOnly ? trimmed.slice(0, -1) : trimmed;
    const anchored = cleaned.startsWith('/') || cleaned.includes('/');
    const body = cleaned.startsWith('/') ? cleaned.slice(1) : cleaned;
    const escaped = body
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '.*')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]');
    const regex = anchored ? new RegExp(`^${escaped}(?:/.*)?$`) : new RegExp(`(?:^|/)${escaped}(?:/.*)?$`);
    patterns.push({ regex, dirOnly, anchored });
  }
  return (relPosix: string, isDir: boolean) =>
    patterns.some(p => (!p.dirOnly || isDir) && p.regex.test(relPosix));
}

async function collectScratchFiles(workdir: string): Promise<ScratchSnapshotFile[]> {
  const isIgnored = await loadScratchIgnoreMatcher(workdir);
  const files: ScratchSnapshotFile[] = [];

  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const relPosix = relative(workdir, full).split(sep).join('/');
      if (SCRATCH_SKIP_REL.has(relPosix)) continue;
      // Never follow symlinks when snapshotting so files outside the workspace cannot be exfiltrated.
      const info = await lstat(full);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        if (SCRATCH_SKIP_DIRS.has(entry.name)) continue;
        if (isIgnored(relPosix, true)) continue;
        await walk(full);
      } else if (info.isFile()) {
        if (isIgnored(relPosix, false)) continue;
        const data = await readFile(full);
        files.push({
          path: relPosix,
          mode: info.mode & 0o777,
          contentBase64: data.toString('base64'),
        });
      }
    }
  };

  await walk(workdir);
  return files;
}

/**
 * Packs a workspace (git worktree or scratch directory) plus an optional
 * exported OpenCode session into a gzipped JSON envelope, enforcing `maxBytes`.
 */
export async function packWorkspaceSnapshot(
  options: PackWorkspaceSnapshotOptions,
): Promise<PackedWorkspaceSnapshot> {
  const exists = await stat(options.workdir).then(
    s => s.isDirectory(),
    () => false,
  );
  if (!exists) {
    throw new WorkspaceError(
      'workspace_lost',
      `workspace directory does not exist on sandbox: ${options.workdir}`,
    );
  }

  const maxBytes = options.maxBytes ?? DEFAULT_MAX_PATCH_BYTES;
  const gitRepo = await isGitWorkTree(options.workdir);
  const now = options.now ?? Date.now;

  const envelope: WorkspaceSnapshotEnvelope = {
    version: 1,
    kind: gitRepo ? 'git' : 'scratch',
    ...(options.repo ? { repo: options.repo } : {}),
    ...(options.baseBranch ? { baseBranch: options.baseBranch } : {}),
    createdAt: now(),
  };

  if (gitRepo) {
    const { baseCommit, diff } = await captureGitDiff(options.workdir);
    envelope.baseCommit = baseCommit;
    if (diff.byteLength > 0) {
      envelope.diffBase64 = diff.toString('base64');
    }
  } else {
    const files = await collectScratchFiles(options.workdir);
    if (files.length > 0) {
      envelope.files = files;
    }
  }

  if (options.sessionId) {
    const exporter = options.exportSession ?? exportOpenCodeSession;
    const exportJson = await exporter(options.sessionId, {
      cwd: options.workdir,
      ...options.sessionOptions,
    });
    envelope.opencodeSession = {
      sessionId: options.sessionId,
      exportJson,
    };
  }

  const archive = gzipSync(Buffer.from(JSON.stringify(envelope), 'utf8'));
  if (archive.byteLength > maxBytes) {
    throw new WorkspaceError(
      'snapshot_too_large',
      `workspace snapshot (${archive.byteLength} bytes gzipped) exceeds limit of ${maxBytes} bytes`,
    );
  }
  return { archive, envelope };
}

export function unpackWorkspaceSnapshot(archive: Buffer): WorkspaceSnapshotEnvelope {
  const raw = gunzipSync(archive).toString('utf8');
  const parsed = JSON.parse(raw) as Partial<WorkspaceSnapshotEnvelope>;
  if (!parsed || parsed.version !== 1 || (parsed.kind !== 'git' && parsed.kind !== 'scratch')) {
    throw new Error('invalid workspace snapshot envelope');
  }
  return parsed as WorkspaceSnapshotEnvelope;
}

function assertSafeRelativePath(workdir: string, relPosix: string): string {
  if (!relPosix || isAbsolute(relPosix) || relPosix.startsWith('/') || relPosix.includes('\0')) {
    throw new Error(`unsafe snapshot file path: ${relPosix}`);
  }
  const normalized = normalize(relPosix).replace(/\\/g, '/');
  if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new Error(`snapshot path escapes workspace: ${relPosix}`);
  }
  const full = resolve(workdir, normalized);
  const root = resolve(workdir);
  if (full !== root && !full.startsWith(`${root}${sep}`)) {
    throw new Error(`snapshot path escapes workspace root: ${relPosix}`);
  }
  return full;
}

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

async function commitExists(workdir: string, sha: string): Promise<boolean> {
  try {
    await run('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: workdir, env: GIT_ENV });
    return true;
  } catch {
    return false;
  }
}

async function checkoutSnapshotBaseCommit(workdir: string, baseCommit: string): Promise<void> {
  if (!COMMIT_SHA_RE.test(baseCommit)) {
    throw new WorkspaceError('workspace_base_commit_missing', `invalid snapshot base commit: ${baseCommit}`);
  }
  const currentHead = (await run('git', ['rev-parse', 'HEAD'], { cwd: workdir, env: GIT_ENV })).stdout.trim();
  if (currentHead === baseCommit) return;

  let present = await commitExists(workdir, baseCommit);
  if (!present) {
    // Public mirrors have an origin remote; attempt to fetch the exact commit if not in the local mirror yet.
    await run('git', ['fetch', '--quiet', 'origin', baseCommit], { cwd: workdir, env: GIT_ENV }).catch(() => {});
    present = await commitExists(workdir, baseCommit);
  }
  if (!present) {
    throw new WorkspaceError(
      'workspace_base_commit_missing',
      `snapshot base commit ${baseCommit} is not available in this repository`,
    );
  }
  await run('git', ['checkout', '--quiet', '--detach', baseCommit], { cwd: workdir, env: GIT_ENV });
}

/**
 * Restores a gzipped workspace snapshot into `workdir` (which may be at a
 * different filesystem path or pod than where it was captured) and imports any
 * captured OpenCode session so callers can resume with `-s <sessionId>`.
 */
export async function restoreWorkspaceSnapshot(
  options: RestoreWorkspaceSnapshotOptions,
): Promise<RestoredWorkspaceSnapshot> {
  const envelope = unpackWorkspaceSnapshot(options.archive);
  await mkdir(options.workdir, { recursive: true });

  let appliedDiff = false;
  let restoredFiles = 0;

  if (envelope.kind === 'git') {
    if (envelope.baseCommit) {
      await checkoutSnapshotBaseCommit(options.workdir, envelope.baseCommit);
    }
    if (envelope.diffBase64) {
      const patchBytes = Buffer.from(envelope.diffBase64, 'base64');
      if (patchBytes.byteLength > 0) {
        const tmpPatch = join(tmpdir(), `ws-restore-${randomBytes(8).toString('hex')}.patch`);
        await writeFile(tmpPatch, patchBytes);
        try {
          await run('git', ['apply', '--binary', '--whitespace=nowarn', tmpPatch], {
            cwd: options.workdir,
            env: GIT_ENV,
            maxBuffer: 16 << 20,
          });
          appliedDiff = true;
        } finally {
          await rm(tmpPatch, { force: true }).catch(() => {});
        }
      }
    }
  } else if (envelope.kind === 'scratch' && Array.isArray(envelope.files)) {
    for (const file of envelope.files) {
      const dest = assertSafeRelativePath(options.workdir, file.path);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, Buffer.from(file.contentBase64, 'base64'), {
        mode: typeof file.mode === 'number' ? file.mode & 0o777 : 0o644,
      });
      restoredFiles += 1;
    }
  }

  let opencodeSessionId: string | undefined;
  if (envelope.opencodeSession?.exportJson) {
    const importer = options.importSession ?? importOpenCodeSession;
    opencodeSessionId = await importer(envelope.opencodeSession.exportJson, {
      cwd: options.workdir,
      ...options.sessionOptions,
    });
  }

  return {
    kind: envelope.kind,
    ...(envelope.repo ? { repo: envelope.repo } : {}),
    ...(envelope.baseBranch ? { baseBranch: envelope.baseBranch } : {}),
    ...(envelope.baseCommit ? { baseCommit: envelope.baseCommit } : {}),
    ...(opencodeSessionId ? { opencodeSessionId } : {}),
    restoredFiles,
    appliedDiff,
  };
}
