import { PR_BODY_REL, PR_TITLE_REL } from '@temporal-code-agent/core/config';
import { execFile, spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { promisify } from 'node:util';

export const run = promisify(execFile);

// No credentials, no prompts: the sandbox only reads public repositories.
const GIT_ENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: process.env.HOME ?? '/tmp',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
};

/** Question file the coder writes when it needs a human; kept out of patches and snapshots. */
export const QUESTION_PATH = '.code-agent/question.md';
/** Candidate learnings the coder may write; kept out of patches and snapshots. */
export const MEMORY_PATH = '.code-agent/memory.md';
/** Every file the coder writes for the workflow, never for the repository. */
export const SIDECAR_PATHS = [QUESTION_PATH, MEMORY_PATH, PR_TITLE_REL, PR_BODY_REL];

export type GitOptions = {
  cwd?: string;
  /** Uses this index file instead of the one in the worktree. */
  indexFile?: string;
};

function gitEnv({ indexFile }: GitOptions): NodeJS.ProcessEnv {
  return indexFile ? { ...GIT_ENV, GIT_INDEX_FILE: indexFile } : GIT_ENV;
}

/** Runs git and returns its stdout. */
export async function git(args: string[], options: GitOptions = {}): Promise<string> {
  const { stdout } = await run('git', args, { cwd: options.cwd, env: gitEnv(options), maxBuffer: 16 << 20 });
  return stdout;
}

export async function isGitDirectory(cwd: string): Promise<boolean> {
  try {
    return (await git(['rev-parse', '--is-inside-work-tree'], { cwd })).trim() === 'true';
  } catch {
    return false;
  }
}

export async function headCommit(cwd: string): Promise<string> {
  return (await git(['rev-parse', 'HEAD'], { cwd })).trim();
}

/** Stages every change, including untracked files, except the agent's sidecar files. */
export async function stageAll(options: GitOptions): Promise<void> {
  await git(['add', '-A', '--', '.', ...SIDECAR_PATHS.map(path => `:(exclude)${path}`)], options);
  for (const path of SIDECAR_PATHS) {
    await git(['reset', '-q', 'HEAD', '--', path], options).catch(() => undefined);
  }
}

/** Streams the binary-safe diff of the staged changes. Stopping early kills git. */
export async function* stagedDiff(options: GitOptions): AsyncGenerator<Buffer> {
  const child = spawn('git', ['diff', '--cached', '--binary', '--no-color', 'HEAD'], {
    cwd: options.cwd,
    env: gitEnv(options),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', d => {
    stderr += d;
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  // The caller may stop reading before `closed` is awaited below.
  closed.catch(() => {});

  let readToEnd = false;
  try {
    yield* child.stdout;
    readToEnd = true;
  } finally {
    if (!readToEnd) child.kill('SIGKILL');
  }
  const code = await closed;
  if (code !== 0) throw new Error(`git diff failed (${code}): ${stderr.trim().slice(-500)}`);
}

/** Removes a directory whose files may be read-only. */
export async function removeTree(dir: string): Promise<void> {
  await run('chmod', ['-R', 'u+w', dir]).catch(() => {});
  await rm(dir, { recursive: true, force: true });
}
