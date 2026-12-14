import { ApplicationFailure } from '@temporalio/activity';
import { execFile, spawn } from 'node:child_process';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  createGitHostFromEnv,
  findBlockedPaths,
  parseExtraBlockedPaths,
  parseNameStatusZ,
  redactSecrets,
  type GitHost,
  type GitRemoteCredential,
} from './gitHost';
import { configuredMaxPatchBytes } from './patchStore';

const run = promisify(execFile);
const DEFAULT_DIR = process.env.ORCHESTRATOR_DIR ?? '/tmp/orchestrator';

const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,99}$/;

/** Repos the orchestrator may read and push with its own credential (env: GIT_ALLOWED_REPOS, comma list). */
export function allowedRepos(): string[] {
  return (process.env.GIT_ALLOWED_REPOS ?? '').split(',').map(s => s.trim()).filter(Boolean);
}
export const isAllowed = (repo: string) => allowedRepos().includes(repo);

function gitEnv(extra?: Record<string, string>) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  };
}

function checked(repo: string, branch: string, host: GitHost) {
  if (!host.validateRepo(repo) || !isAllowed(repo)) {
    throw new Error(`repo not allowed: ${repo}`);
  }
  if (!BRANCH.test(branch) || branch.includes('..')) {
    throw new Error('bad branch');
  }
}

let defaultHost: GitHost | undefined;
function hostFromEnv(): GitHost {
  return (defaultHost ??= createGitHostFromEnv());
}

async function execGit(
  cwd: string | undefined,
  args: string[],
  cred?: GitRemoteCredential,
  extraOpts: { encoding?: 'buffer'; maxBuffer?: number; hostName?: GitHost['name'] } = {},
) {
  try {
    return await run('git', args, {
      ...(cwd ? { cwd } : {}),
      env: gitEnv(cred?.env),
      maxBuffer: extraOpts.maxBuffer ?? 64 << 20,
      ...(extraOpts.encoding ? { encoding: extraOpts.encoding } : {}),
    });
  } catch (error) {
    const err = error as Error & { stderr?: string | Buffer; stdout?: string | Buffer };
    const rawMsg = [
      err.message,
      err.stderr ? String(err.stderr) : '',
    ]
      .filter(Boolean)
      .join('\n');
    const safe = redactSecrets(rawMsg, cred?.redactTokens);
    if (
      extraOpts.hostName === 'gitlab' &&
      /401|403|Authentication failed|Access denied/i.test(safe)
    ) {
      throw new Error(
        `GitLab git operation failed: access token may be expired, revoked, or missing write_repository scope.\n${safe}`,
      );
    }
    throw new Error(safe);
  }
}

async function mirror(
  repo: string,
  branch: string,
  host: GitHost,
  dir: string,
): Promise<{ path: string; cred: GitRemoteCredential }> {
  checked(repo, branch, host);
  const cred = await host.getRemoteCredential(repo);
  const safeName = repo.replace(/[^A-Za-z0-9_.-]/g, '__');
  const path = join(dir, 'mirrors', `${safeName}.git`);
  await mkdir(join(dir, 'mirrors'), { recursive: true });
  const exists = await stat(path).then(() => true, () => false);
  if (!exists) {
    await execGit(undefined, ['clone', '--mirror', '--quiet', cred.url, path], cred, { hostName: host.name });
    // Keep persistent .git/config free of short-lived tokens.
    if (cred.cleanUrl !== cred.url) {
      await execGit(path, ['remote', 'set-url', 'origin', cred.cleanUrl], cred, { hostName: host.name });
    }
  } else {
    await execGit(
      path,
      ['fetch', '--prune', '--quiet', cred.url, '+refs/heads/*:refs/heads/*'],
      cred,
      { hostName: host.name },
    );
  }
  return { path, cred };
}

export type GitOperationOptions = {
  host?: GitHost;
  dir?: string;
  extraBlockedPaths?: string[];
};

/** A bundle with just one branch, for a sandbox that has no credential of its own. */
export async function bundle(
  repo: string,
  branch: string,
  options: GitOperationOptions = {},
): Promise<Buffer> {
  const host = options.host ?? hostFromEnv();
  const dir = options.dir ?? DEFAULT_DIR;
  const { path, cred } = await mirror(repo, branch, host, dir);
  const out = await execGit(
    path,
    ['bundle', 'create', '-', `refs/heads/${branch}`],
    cred,
    { encoding: 'buffer', maxBuffer: 256 << 20, hostName: host.name },
  );
  return out.stdout as unknown as Buffer;
}

function withInput(cwd: string, args: string[], input: string | Buffer, cred?: GitRemoteCredential) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn('git', args, { cwd, env: gitEnv(cred?.env), stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', d => (err += d));
    child.on('error', error => reject(new Error(redactSecrets(error.message, cred?.redactTokens))));
    child.on('close', code =>
      code === 0
        ? resolve()
        : reject(new Error(`git ${args[0]} failed: ${redactSecrets(err.trim().slice(-500), cred?.redactTokens)}`)),
    );
    child.stdin.end(input);
  });
}

export type PushInput = { repo: string; baseBranch: string; branch: string; patch: string | Buffer; title: string };

export type PushResult = {
  branchUrl: string;
  compareUrl: string;
  sha: string;
  files: string[];
  changeUrl?: string;
  changeNumber?: number;
};

/**
 * Applies the sandbox's patch on a fresh checkout of the base branch, enforces
 * blocked CI/config path rules before committing, pushes a new branch (or
 * reuses an identical already-pushed branch on activity retry), and opens a
 * PR/MR when using an API-backed `GitHost`.
 */
export async function pushPatch(
  input: PushInput,
  options: GitOperationOptions = {},
): Promise<PushResult> {
  const host = options.host ?? hostFromEnv();
  const dir = options.dir ?? DEFAULT_DIR;
  const limit = configuredMaxPatchBytes();
  const patchBytes = Buffer.isBuffer(input.patch) ? input.patch.byteLength : Buffer.byteLength(input.patch);
  if (patchBytes > limit) throw new Error(`patch is larger than ${limit} bytes`);
  const patchText = Buffer.isBuffer(input.patch) ? input.patch.toString('utf8') : input.patch;
  if (!patchText.trim()) throw new Error('empty patch');
  if (!/^code-agent\/[A-Za-z0-9._/-]+$/.test(input.branch) || input.branch.includes('..')) {
    throw new Error('bad target branch name');
  }

  const { path, cred } = await mirror(input.repo, input.baseBranch, host, dir);
  const work = join(dir, 'work', input.branch.replace(/[^A-Za-z0-9]/g, '_'));
  await rm(work, { recursive: true, force: true });
  await execGit(path, ['worktree', 'prune'], cred);
  await execGit(path, ['worktree', 'add', '--detach', work, `refs/heads/${input.baseBranch}`], cred);
  try {
    await withInput(work, ['apply', '--index', '--whitespace=nowarn', '-'], input.patch, cred);

    const nameStatusOut = String(
      (await execGit(work, ['diff', '--cached', '--name-status', '-z', '-M'], cred)).stdout,
    );
    const touchedPaths = parseNameStatusZ(nameStatusOut);
    if (touchedPaths.some(f => f === '.git' || f.startsWith('.git/'))) {
      throw ApplicationFailure.nonRetryable('patch touches .git', 'BlockedPath');
    }

    const blockedPatterns = [
      ...host.defaultBlockedPaths,
      ...(options.extraBlockedPaths ?? parseExtraBlockedPaths(process.env.GIT_BLOCKED_PATHS)),
    ];
    const blocked = findBlockedPaths(touchedPaths, blockedPatterns);
    if (blocked.length > 0) {
      throw ApplicationFailure.nonRetryable(
        `patch modifies blocked CI/config paths: ${blocked.join(', ')}`,
        'BlockedPath',
      );
    }

    const files = String((await execGit(work, ['diff', '--cached', '--name-only'], cred)).stdout)
      .split('\n')
      .filter(Boolean);

    const localTree = String((await execGit(work, ['write-tree'], cred)).stdout).trim();
    const existing = String(
      (await execGit(path, ['ls-remote', '--heads', cred.url, input.branch], cred, { hostName: host.name })).stdout,
    ).trim();

    let sha: string;
    if (existing) {
      const remoteSha = existing.split(/\s+/)[0];
      await execGit(path, ['fetch', '--quiet', cred.url, `refs/heads/${input.branch}`], cred, {
        hostName: host.name,
      });
      const remoteTree = String((await execGit(path, ['rev-parse', 'FETCH_HEAD^{tree}'], cred)).stdout).trim();
      if (remoteTree !== localTree) {
        throw ApplicationFailure.nonRetryable(
          `branch ${input.branch} already exists with different content`,
          'BranchExists',
        );
      }
      // Identical tree already pushed (e.g. Temporal activity retry after openChange failure):
      // skip commit/push and proceed directly to idempotent openChange.
      sha = remoteSha;
    } else {
      await execGit(
        work,
        [
          '-c',
          'user.name=code-agent',
          '-c',
          'user.email=code-agent@users.noreply.github.com',
          'commit',
          '--quiet',
          '-m',
          input.title.slice(0, 200),
        ],
        cred,
      );
      // A --mirror clone sets remote.origin.mirror, which forbids refspecs: push to the URL itself.
      await execGit(work, ['push', '--quiet', cred.url, `HEAD:refs/heads/${input.branch}`], cred, {
        hostName: host.name,
      });
      sha = String((await execGit(work, ['rev-parse', 'HEAD'], cred)).stdout).trim();
    }

    const change = await host.openChange({
      repo: input.repo,
      baseBranch: input.baseBranch,
      headBranch: input.branch,
      title: input.title,
    });
    const urls = host.branchUrls(input.repo, input.baseBranch, input.branch);

    return {
      branchUrl: urls.branchUrl,
      compareUrl: urls.compareUrl,
      sha,
      files,
      ...(change.changeUrl ? { changeUrl: change.changeUrl } : {}),
      ...(change.changeNumber !== undefined ? { changeNumber: change.changeNumber } : {}),
    };
  } finally {
    await execGit(path, ['worktree', 'remove', '--force', work], cred).catch(() =>
      rm(work, { recursive: true, force: true }),
    );
  }
}
