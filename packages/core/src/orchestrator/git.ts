import { ApplicationFailure } from '@temporalio/activity';
import { execFile } from 'node:child_process';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  AGENT_COMMITTER_EMAIL,
  AGENT_COMMITTER_NAME,
  BRANCH_RE,
  isAgentBranch,
} from '../config';
import {
  createGitHostFromEnv,
  findBlockedPaths,
  parseExtraBlockedPaths,
  parseNameStatusZ,
  redactSecrets,
  type GitHost,
  type GitRemoteCredential,
} from './gitHost';
import { isReadable, isWritable } from './repoAccess';
import { truncateHeadTail } from '../truncate';

const run = promisify(execFile);
const DEFAULT_DIR = process.env.ORCHESTRATOR_DIR ?? '/tmp/orchestrator';

/**
 * Membership of `GIT_ALLOWED_REPOS` only. Writable and readable checks, which
 * also honour `GIT_WRITABLE_REPOS` and `GIT_READABLE_REPOS`, live in repoAccess.
 * When those variables are unset, readable and writable are this list.
 */
export const isAllowed = (repo: string) => parseExtraBlockedPaths(process.env.GIT_ALLOWED_REPOS).includes(repo);

export { validateConfiguredRepo } from './repoAccess';

function checked(repo: string, branch: string, host: GitHost, skipReadable = false) {
  // skipReadable is only for a bundle the proxy already authorized for a run.
  // Push and every other caller still require the readable allowlist.
  if (!host.validateRepo(repo) || (!skipReadable && !isReadable(repo))) {
    throw new Error(`repo not allowed: ${repo}`);
  }
  if (!BRANCH_RE.test(branch) || branch.includes('..')) {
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
  extraOpts: { encoding?: 'buffer'; maxBuffer?: number; input?: string | Buffer } = {},
) {
  // promisify(execFile) attaches the ChildProcess; `git apply -` reads the patch from that stdin.
  const pending = run('git', args, {
    ...(cwd ? { cwd } : {}),
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? '/tmp',
      GIT_TERMINAL_PROMPT: '0',
      ...cred?.env,
    },
    maxBuffer: extraOpts.maxBuffer ?? 64 << 20,
    ...(extraOpts.encoding ? { encoding: extraOpts.encoding } : {}),
  });
  try {
    if (extraOpts.input !== undefined) pending.child.stdin!.end(extraOpts.input);
    return await pending;
  } catch (error) {
    const err = error as Error & { stderr?: string | Buffer; stdout?: string | Buffer };
    const stderr = err.stderr ? String(err.stderr) : '';
    // execFile's "Command failed" message already ends with stderr; append it only when it is missing.
    const rawMsg = stderr && !err.message.includes(stderr) ? `${err.message}\n${stderr}` : err.message;
    // Redact before truncating so a token cut in half by truncation can never leak.
    throw new Error(truncateHeadTail(redactSecrets(rawMsg, cred?.redactTokens), 2000));
  }
}

async function mirror(
  repo: string,
  branch: string,
  host: GitHost,
  dir: string,
  skipReadable = false,
): Promise<{ path: string; cred: GitRemoteCredential }> {
  checked(repo, branch, host, skipReadable);
  const cred = await host.getRemoteCredential(repo);
  const safeName = repo.replace(/[^A-Za-z0-9_.-]/g, '__');
  const path = join(dir, 'mirrors', `${safeName}.git`);
  await mkdir(join(dir, 'mirrors'), { recursive: true });
  const exists = await stat(path).then(() => true, () => false);
  if (!exists) {
    await execGit(undefined, ['clone', '--mirror', '--quiet', cred.url, path], cred);
    // Keep persistent .git/config free of short-lived tokens.
    if (cred.cleanUrl !== cred.url) {
      await execGit(path, ['remote', 'set-url', 'origin', cred.cleanUrl], cred);
    }
  } else {
    await execGit(path, ['fetch', '--prune', '--quiet', cred.url, '+refs/heads/*:refs/heads/*'], cred);
  }
  return { path, cred };
}

export type GitOperationOptions = {
  host?: GitHost;
  dir?: string;
  extraBlockedPaths?: string[];
  /** Test seam: runs after the local commit is created and before the push. */
  beforePush?: () => Promise<void>;
  /**
   * Fetch a repository the proxy already granted to a run, including one that
   * is not on the readable allowlist. Push never sets this.
   */
  skipReadableCheck?: boolean;
};

/** A bundle with just one branch, for a sandbox that has no credential of its own. */
export async function bundle(
  repo: string,
  branch: string,
  options: GitOperationOptions = {},
): Promise<Buffer> {
  const host = options.host ?? hostFromEnv();
  const dir = options.dir ?? DEFAULT_DIR;
  const { path, cred } = await mirror(repo, branch, host, dir, options.skipReadableCheck === true);
  const out = await execGit(
    path,
    ['bundle', 'create', '-', `refs/heads/${branch}`],
    cred,
    { encoding: 'buffer', maxBuffer: 256 << 20 },
  );
  return out.stdout as unknown as Buffer;
}

export type PushInput = {
  repo: string;
  baseBranch: string;
  branch: string;
  patch: string | Buffer;
  title: string;
  /** Apply on the current head of `branch` and fast-forward push; never open a new PR/MR. */
  revise?: boolean;
};

export type PushResult = {
  branchUrl: string;
  compareUrl: string;
  sha: string;
  files: string[];
  changeUrl?: string;
  changeNumber?: number;
};

async function commitLocal(work: string, cred: GitRemoteCredential, title: string): Promise<void> {
  await execGit(
    work,
    [
      '-c',
      `user.name=${AGENT_COMMITTER_NAME}`,
      '-c',
      `user.email=${AGENT_COMMITTER_EMAIL}`,
      'commit',
      '--quiet',
      '-m',
      title.slice(0, 200),
    ],
    cred,
  );
}

function nonFastForwardFailure(branch: string, detail?: string): ApplicationFailure {
  const suffix = detail ? `: ${detail}` : ' (remote moved)';
  return ApplicationFailure.nonRetryable(`push to ${branch} is not a fast-forward${suffix}`, 'NonFastForward');
}

/**
 * Applies the patch on `work`. Returns true when revise mode sees the patch already
 * on HEAD (idempotent activity retry) so the caller can skip commit/push.
 */
async function applyPatch(
  work: string,
  cred: GitRemoteCredential,
  patch: string | Buffer,
  revise: boolean,
  branch: string,
): Promise<boolean> {
  try {
    await execGit(work, ['apply', '--index', '--whitespace=nowarn', '-'], cred, { input: patch });
    return false;
  } catch (error) {
    if (!revise) throw error;
    try {
      await execGit(work, ['apply', '--reverse', '--check', '--whitespace=nowarn', '-'], cred, {
        input: patch,
      });
      return true;
    } catch {
      throw ApplicationFailure.nonRetryable(
        `patch does not apply on ${branch}: ${truncateHeadTail((error as Error).message, 800)}`,
        'PatchApplyFailed',
      );
    }
  }
}

async function commitAndFastForwardPush(
  work: string,
  mirrorPath: string,
  cred: GitRemoteCredential,
  input: PushInput,
  options: GitOperationOptions,
): Promise<string> {
  await commitLocal(work, cred, input.title);
  if (options.beforePush) await options.beforePush();
  await execGit(mirrorPath, ['fetch', '--quiet', cred.url, `refs/heads/${input.branch}`], cred);
  const latestRemote = String((await execGit(mirrorPath, ['rev-parse', 'FETCH_HEAD'], cred)).stdout).trim();
  const localSha = String((await execGit(work, ['rev-parse', 'HEAD'], cred)).stdout).trim();
  const isAncestor = await execGit(
    mirrorPath,
    ['merge-base', '--is-ancestor', latestRemote, localSha],
    cred,
  ).then(
    () => true,
    () => false,
  );
  if (!isAncestor) throw nonFastForwardFailure(input.branch);
  try {
    await execGit(work, ['push', '--quiet', cred.url, `HEAD:refs/heads/${input.branch}`], cred);
  } catch (error) {
    const msg = (error as Error).message;
    if (/non-fast-forward|fetch first|\[rejected\]/i.test(msg)) {
      throw nonFastForwardFailure(input.branch, truncateHeadTail(msg, 500));
    }
    throw error;
  }
  return localSha;
}

function withChange(
  urls: { branchUrl: string; compareUrl: string },
  sha: string,
  files: string[],
  change: { changeUrl?: string; changeNumber?: number },
): PushResult {
  return {
    branchUrl: urls.branchUrl,
    compareUrl: urls.compareUrl,
    sha,
    files,
    ...(change.changeUrl ? { changeUrl: change.changeUrl } : {}),
    ...(change.changeNumber !== undefined ? { changeNumber: change.changeNumber } : {}),
  };
}

/**
 * Applies the sandbox's patch on a fresh checkout of the base branch, enforces
 * blocked CI/config path rules before committing, pushes a new branch (or
 * reuses an identical already-pushed branch on activity retry), and opens a
 * PR/MR when using an API-backed `GitHost`.
 *
 * With `revise: true`, applies on the current head of `branch`, pushes
 * fast-forward only, and returns the existing PR/MR via `GitHost.findChange`.
 */
export async function pushPatch(
  input: PushInput,
  options: GitOperationOptions = {},
): Promise<PushResult> {
  const host = options.host ?? hostFromEnv();
  const dir = options.dir ?? DEFAULT_DIR;
  if (!isAgentBranch(input.branch)) {
    throw new Error('bad target branch name');
  }
  // A readable-only repository can be bundled. It cannot be pushed.
  // A repository on neither list still fails inside mirror as "repo not allowed".
  if (isReadable(input.repo) && !isWritable(input.repo)) {
    throw new Error(`repo not writable: ${input.repo}`);
  }

  const checkout = input.revise ? input.branch : input.baseBranch;
  const { path, cred } = await mirror(input.repo, checkout, host, dir);
  const work = join(dir, 'work', input.branch.replace(/[^A-Za-z0-9]/g, '_'));
  await rm(work, { recursive: true, force: true });
  await execGit(path, ['worktree', 'prune'], cred);
  try {
    await execGit(path, ['worktree', 'add', '--detach', work, `refs/heads/${checkout}`], cred);
  } catch (error) {
    const msg = (error as Error).message;
    if (input.revise && /invalid reference|unknown revision|not a valid/i.test(msg)) {
      throw ApplicationFailure.nonRetryable(`branch ${input.branch} does not exist`, 'BranchNotFound');
    }
    throw error;
  }
  try {
    const alreadyApplied = await applyPatch(work, cred, input.patch, input.revise === true, input.branch);
    const urls = host.branchUrls(input.repo, input.baseBranch, input.branch);

    if (alreadyApplied) {
      const sha = String((await execGit(work, ['rev-parse', 'HEAD'], cred)).stdout).trim();
      const files = String(
        (await execGit(work, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'], cred)).stdout,
      )
        .split('\n')
        .filter(Boolean);
      return withChange(urls, sha, files, await host.findChange(input.repo, input.branch));
    }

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
      (await execGit(path, ['ls-remote', '--heads', cred.url, input.branch], cred)).stdout,
    ).trim();

    let sha: string;
    if (input.revise) {
      if (!existing) {
        throw ApplicationFailure.nonRetryable(`branch ${input.branch} does not exist`, 'BranchNotFound');
      }
      const remoteSha = existing.split(/\s+/)[0];
      await execGit(path, ['fetch', '--quiet', cred.url, `refs/heads/${input.branch}`], cred);
      const remoteTree = String((await execGit(path, ['rev-parse', 'FETCH_HEAD^{tree}'], cred)).stdout).trim();
      if (remoteTree === localTree) {
        sha = remoteSha;
      } else {
        sha = await commitAndFastForwardPush(work, path, cred, input, options);
      }
    } else if (existing) {
      const remoteSha = existing.split(/\s+/)[0];
      await execGit(path, ['fetch', '--quiet', cred.url, `refs/heads/${input.branch}`], cred);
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
      await commitLocal(work, cred, input.title);
      // A --mirror clone sets remote.origin.mirror, which forbids refspecs: push to the URL itself.
      await execGit(work, ['push', '--quiet', cred.url, `HEAD:refs/heads/${input.branch}`], cred);
      sha = String((await execGit(work, ['rev-parse', 'HEAD'], cred)).stdout).trim();
    }

    const change = input.revise
      ? await host.findChange(input.repo, input.branch)
      : await host.openChange({
          repo: input.repo,
          baseBranch: input.baseBranch,
          headBranch: input.branch,
          title: input.title,
        });
    return withChange(urls, sha, files, change);
  } finally {
    await execGit(path, ['worktree', 'remove', '--force', work], cred).catch(() =>
      rm(work, { recursive: true, force: true }),
    );
  }
}

/**
 * Counts commits on `targetBranch` that are not on `baseBranch` and whose
 * committer email is the code-agent identity used by `pushPatch`.
 */
export async function countAgentRevisions(
  input: { repo: string; baseBranch: string; targetBranch: string },
  options: GitOperationOptions = {},
): Promise<number> {
  const host = options.host ?? hostFromEnv();
  const dir = options.dir ?? DEFAULT_DIR;
  if (!isAgentBranch(input.targetBranch)) {
    throw new Error('bad target branch name');
  }
  checked(input.repo, input.baseBranch, host);
  const { path, cred } = await mirror(input.repo, input.targetBranch, host, dir);
  try {
    const out = await execGit(
      path,
      ['log', '--format=%ce', `refs/heads/${input.baseBranch}..refs/heads/${input.targetBranch}`],
      cred,
    );
    return String(out.stdout)
      .split('\n')
      .map(line => line.trim())
      .filter(email => email === AGENT_COMMITTER_EMAIL).length;
  } catch (error) {
    const msg = (error as Error).message;
    if (/unknown revision|bad revision|invalid/i.test(msg)) {
      throw ApplicationFailure.nonRetryable(
        `cannot count revisions on ${input.targetBranch}: ${truncateHeadTail(msg, 500)}`,
        'BranchNotFound',
      );
    }
    throw error;
  }
}

/**
 * Links to `branch` and its open PR/MR, without cloning. Best effort: when the
 * PR/MR lookup fails, only the branch link is returned.
 */
export async function branchLinksFor(
  input: { repo: string; baseBranch: string; branch: string },
  options: GitOperationOptions = {},
): Promise<{ branchUrl?: string; changeUrl?: string }> {
  const host = options.host ?? hostFromEnv();
  const links: { branchUrl?: string; changeUrl?: string } = {};
  try {
    links.branchUrl = host.branchUrls(input.repo, input.baseBranch, input.branch).branchUrl;
  } catch {
    // Keep going: links are informational.
  }
  try {
    const change = await host.findChange(input.repo, input.branch);
    if (change.changeUrl) links.changeUrl = change.changeUrl;
  } catch {
    // Keep going: links are informational.
  }
  return links;
}
