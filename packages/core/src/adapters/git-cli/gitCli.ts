import { ApplicationFailure } from '@temporalio/activity';
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { findBlockedPaths, parseNameStatusZ } from '../../domain/security/blockedPaths';
import { redactSecrets, redactText } from '../../domain/security/redact';
import {
  DEFAULT_PR_BODY,
  fillPlaceholders,
  MAX_PR_BODY_CHARS,
  type PrPlaceholders,
} from '../../domain/shared/changeText';
import {
  AGENT_COMMITTER_EMAIL,
  AGENT_COMMITTER_NAME,
  MEMORY_COMMIT_TITLE,
  MEMORY_FILE_NAME_RE,
  parseCommaList,
  REPO_MEMORY_DIR,
} from '../../domain/shared/constants';
import { COMMIT_SHA_RE, isAgentBranch, isValidBranch } from '../../domain/shared/repoPath';
import { truncateHeadTail } from '../../domain/shared/truncate';
import type { GitHost, GitRemoteCredential } from '../../usecases/ports/gitHost';
import type { PushResult } from '../../usecases/ports/orchestratorActivities';
import { isReadable, isWritable } from '../env-config/repoAllowlistEnv';
import { createGitHostFromEnv } from '../git-host';

const run = promisify(execFile);
const DEFAULT_DIR = process.env.ORCHESTRATOR_DIR ?? '/tmp/orchestrator';

export type GitOperationOptions = {
  host?: GitHost;
  dir?: string;
  extraBlockedPaths?: string[];
  /** Test seam: runs after the local commit is created and before the push. */
  beforePush?: () => Promise<void>;
  /**
   * Optional 40-hex commit SHA required for restoring a workspace snapshot.
   * When set, `bundle()` ensures this commit is fetched and included in the
   * bundle under `refs/code-agent-base/<sha>` even if the branch tip moved on.
   */
  baseCommit?: string;
};

export type BundleOptions = GitOperationOptions & {
  /**
   * Bundle a repository the proxy already granted to a run, including one that
   * is not on the readable allowlist. No other operation can skip that check.
   */
  skipReadableCheck?: boolean;
};

let defaultHost: GitHost | undefined;
function hostFor(options: GitOperationOptions): GitHost {
  return options.host ?? (defaultHost ??= createGitHostFromEnv());
}

type GitRunOptions = { encoding?: 'buffer'; maxBuffer?: number; input?: string | Buffer };

async function execGit(
  cwd: string | undefined,
  args: string[],
  cred: GitRemoteCredential,
  { input, encoding, maxBuffer = 64 << 20 }: GitRunOptions = {},
) {
  // promisify(execFile) attaches the ChildProcess; `git apply -` reads the patch from that stdin.
  const pending = run('git', args, {
    ...(cwd ? { cwd } : {}),
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? '/tmp',
      GIT_TERMINAL_PROMPT: '0',
      ...cred.env,
    },
    maxBuffer,
    ...(encoding ? { encoding } : {}),
  });
  try {
    if (input !== undefined) {
      // git can exit before it reads all of its input. The command's own failure reports that.
      pending.child.stdin!.on('error', () => {});
      pending.child.stdin!.end(input);
    }
    return await pending;
  } catch (error) {
    const err = error as Error & { stderr?: string | Buffer };
    const stderr = err.stderr ? String(err.stderr) : '';
    // execFile's "Command failed" message already ends with stderr; append it only when it is missing.
    const rawMsg = stderr && !err.message.includes(stderr) ? `${err.message}\n${stderr}` : err.message;
    // Redact before truncating so a token cut in half by truncation can never leak.
    throw new Error(truncateHeadTail(redactSecrets(rawMsg, cred.redactTokens), 2000));
  }
}

/** Git commands bound to one directory and one credential. */
class GitDir {
  constructor(
    readonly path: string,
    readonly cred: GitRemoteCredential,
  ) {}

  run(args: string[], options?: GitRunOptions) {
    return execGit(this.path, args, this.cred, options);
  }

  async text(args: string[], options?: GitRunOptions): Promise<string> {
    return String((await this.run(args, options)).stdout);
  }

  async lines(args: string[]): Promise<string[]> {
    return (await this.text(args)).split('\n').filter(Boolean);
  }

  async revParse(ref: string): Promise<string> {
    return (await this.text(['rev-parse', ref])).trim();
  }

  succeeds(args: string[]): Promise<boolean> {
    return this.run(args).then(
      () => true,
      () => false,
    );
  }

  /** Fetches `branch` from the remote into `FETCH_HEAD`. */
  async fetchHead(branch: string): Promise<void> {
    await this.run(['fetch', '--quiet', this.cred.url, `refs/heads/${branch}`]);
  }

  /** A --mirror clone sets remote.origin.mirror, which forbids refspecs: push to the URL itself. */
  async pushCommit(sha: string, branch: string): Promise<void> {
    await this.run(['push', '--quiet', this.cred.url, `${sha}:refs/heads/${branch}`]);
  }

  async commit(title: string): Promise<void> {
    const identity = ['-c', `user.name=${AGENT_COMMITTER_NAME}`, '-c', `user.email=${AGENT_COMMITTER_EMAIL}`];
    await this.run([...identity, 'commit', '--quiet', '-m', title.slice(0, 200)]);
  }
}

function assertReadable(repo: string, branch: string, options: GitOperationOptions): void {
  if (!isReadable(repo)) throw repoNotAllowed(repo);
  assertValidSource(repo, branch, options);
}

function assertValidSource(repo: string, branch: string, options: GitOperationOptions): void {
  if (!hostFor(options).validateRepo(repo)) throw repoNotAllowed(repo);
  if (!isValidBranch(branch)) {
    throw new Error('bad branch');
  }
}

function repoNotAllowed(repo: string): Error {
  return new Error(`repo not allowed: ${repo}`);
}

function assertPushTarget(repo: string, branch: string): void {
  assertAgentBranch(branch);
  // A readable-only repository can be bundled. It cannot be pushed.
  // A repository on neither list still fails inside openMirror as "repo not allowed".
  if (isReadable(repo) && !isWritable(repo)) {
    throw new Error(`repo not writable: ${repo}`);
  }
}

function assertAgentBranch(branch: string): void {
  if (!isAgentBranch(branch)) throw new Error('bad target branch name');
}

/** Opens the local mirror of a repository on the readable allowlist. */
async function openMirror(repo: string, branch: string, options: GitOperationOptions): Promise<GitDir> {
  assertReadable(repo, branch, options);
  return updateMirror(repo, options);
}

/** Clones or updates the local mirror of `repo`. The caller checks access first. */
async function updateMirror(repo: string, options: GitOperationOptions): Promise<GitDir> {
  const cred = await hostFor(options).getRemoteCredential(repo);
  const mirrors = join(options.dir ?? DEFAULT_DIR, 'mirrors');
  const mirror = new GitDir(join(mirrors, `${repo.replace(/[^A-Za-z0-9_.-]/g, '__')}.git`), cred);
  await mkdir(mirrors, { recursive: true });
  const exists = await stat(mirror.path).then(() => true, () => false);
  if (exists) {
    await mirror.run(['fetch', '--prune', '--quiet', cred.url, '+refs/heads/*:refs/heads/*']);
    return mirror;
  }
  await execGit(undefined, ['clone', '--mirror', '--quiet', cred.url, mirror.path], cred);
  // Keep persistent .git/config free of short-lived tokens.
  if (cred.cleanUrl !== cred.url) {
    await mirror.run(['remote', 'set-url', 'origin', cred.cleanUrl]);
  }
  return mirror;
}

const branchQueues = new Map<string, Promise<unknown>>();

/** Runs one writer at a time for a branch of a repository, within this process. */
async function withBranchLock<T>(repo: string, branch: string, fn: () => Promise<T>): Promise<T> {
  const key = `${repo}\n${branch}`;
  const result = (branchQueues.get(key) ?? Promise.resolve()).then(fn);
  const settled = result.catch(() => {});
  branchQueues.set(key, settled);
  try {
    return await result;
  } finally {
    if (branchQueues.get(key) === settled) branchQueues.delete(key);
  }
}

/**
 * Runs `fn` on a temporary detached checkout of `branch`, which is always removed.
 * Each call gets its own directory.
 * With `reportMissing`, a branch that does not exist fails as `BranchNotFound`.
 */
async function withWorktree<T>(
  mirror: GitDir,
  options: GitOperationOptions,
  { name, branch, reportMissing }: { name: string; branch: string; reportMissing: boolean },
  fn: (work: GitDir) => Promise<T>,
): Promise<T> {
  const root = join(options.dir ?? DEFAULT_DIR, 'work');
  await mkdir(root, { recursive: true });
  const work = new GitDir(await mkdtemp(join(root, `${name.slice(0, 100)}-`)), mirror.cred);
  await mirror.run(['worktree', 'prune']);
  try {
    await mirror.run(['worktree', 'add', '--detach', work.path, `refs/heads/${branch}`]).catch((error: Error) => {
      const missing = /invalid reference|unknown revision|not a valid/i.test(error.message);
      throw reportMissing && missing ? branchNotFound(branch) : error;
    });
    return await fn(work);
  } finally {
    await mirror
      .run(['worktree', 'remove', '--force', work.path])
      .catch(() => rm(work.path, { recursive: true, force: true }));
  }
}

/** Creates a temporary ref for `sha`, fetching it when needed. Undefined when the remote no longer has it. */
async function pinCommit(mirror: GitDir, sha: string): Promise<string | undefined> {
  const probe = ['cat-file', '-e', `${sha}^{commit}`];
  if (!(await mirror.succeeds(probe))) {
    await mirror.succeeds(['fetch', '--quiet', mirror.cred.url, sha]);
    if (!(await mirror.succeeds(probe))) return undefined;
  }
  const ref = `refs/code-agent-base/${sha}`;
  await mirror.run(['update-ref', ref, sha]);
  return ref;
}

/** A bundle with one branch (and optional snapshot `baseCommit`), for a sandbox that has no credential of its own. */
export async function bundle(repo: string, branch: string, options: BundleOptions = {}): Promise<Buffer> {
  if (options.skipReadableCheck) assertValidSource(repo, branch, options);
  else assertReadable(repo, branch, options);
  const mirror = await updateMirror(repo, options);
  if (options.baseCommit && !COMMIT_SHA_RE.test(options.baseCommit)) {
    throw new Error('bad baseCommit');
  }
  const pinned = options.baseCommit ? await pinCommit(mirror, options.baseCommit) : undefined;
  const refs = [`refs/heads/${branch}`, ...(pinned ? [pinned] : [])];
  try {
    const out = await mirror.run(['bundle', 'create', '-', ...refs], { encoding: 'buffer', maxBuffer: 256 << 20 });
    return out.stdout as unknown as Buffer;
  } finally {
    if (pinned) await mirror.succeeds(['update-ref', '-d', pinned]);
  }
}

export type PushInput = {
  repo: string;
  baseBranch: string;
  branch: string;
  patch: string | Buffer;
  title: string;
  /** Apply on the current head of `branch` and fast-forward push; never open a new PR/MR. */
  revise?: boolean;
  /** Description template of a new PR/MR. The built-in one applies when it is missing. */
  body?: string;
} & Omit<PrPlaceholders, 'diffStat'>;

function branchNotFound(branch: string): ApplicationFailure {
  return ApplicationFailure.nonRetryable(`branch ${branch} does not exist`, 'BranchNotFound');
}

function blockedPath(message: string): ApplicationFailure {
  return ApplicationFailure.nonRetryable(message, 'BlockedPath');
}

function nonFastForwardFailure(branch: string, detail?: string): ApplicationFailure {
  const suffix = detail ? `: ${detail}` : ' (remote moved)';
  return ApplicationFailure.nonRetryable(`push to ${branch} is not a fast-forward${suffix}`, 'NonFastForward');
}

function touchesGitDir(paths: readonly string[]): boolean {
  return paths.some(path => path === '.git' || path.startsWith('.git/'));
}

/**
 * Applies the patch on `work`. Returns true when revise mode sees the patch already
 * on HEAD (idempotent activity retry) so the caller can skip commit/push.
 * Falls back to `git apply --3way --index` so patches computed against an older
 * snapshot `baseCommit` still apply cleanly when the base branch moved without conflicts.
 */
async function applyPatch(work: GitDir, { patch, revise, branch }: PushInput): Promise<boolean> {
  const apply = (...flags: string[]) => work.run(['apply', ...flags, '--whitespace=nowarn', '-'], { input: patch });
  const applied = await apply('--index').then(() => true, () => false);
  if (applied) return false;
  if (revise) {
    const alreadyOnHead = await apply('--reverse', '--check').then(() => true, () => false);
    if (alreadyOnHead) return true;
  }
  try {
    await apply('--3way', '--index');
    return false;
  } catch (error) {
    await work.succeeds(['reset', '--hard', 'HEAD']);
    await work.succeeds(['clean', '-fd']);
    throw ApplicationFailure.nonRetryable(
      `patch does not apply on ${branch}: ${truncateHeadTail((error as Error).message, 800)}`,
      'PatchApplyFailed',
    );
  }
}

async function commitAndFastForwardPush(
  work: GitDir,
  mirror: GitDir,
  { branch, title }: { branch: string; title: string },
  options: GitOperationOptions,
  /** Checks the commit that is pushed, against the branch head it replaces. */
  verify?: (from: string, sha: string) => Promise<void>,
): Promise<string> {
  await work.commit(title);
  if (options.beforePush) await options.beforePush();
  await mirror.fetchHead(branch);
  const latestRemote = await mirror.revParse('FETCH_HEAD');
  const localSha = await work.revParse('HEAD');
  if (!(await mirror.succeeds(['merge-base', '--is-ancestor', latestRemote, localSha]))) {
    throw nonFastForwardFailure(branch);
  }
  await verify?.(latestRemote, localSha);
  try {
    await work.pushCommit(localSha, branch);
  } catch (error) {
    const msg = (error as Error).message;
    if (/non-fast-forward|fetch first|\[rejected\]/i.test(msg)) {
      throw nonFastForwardFailure(branch, truncateHeadTail(msg, 500));
    }
    throw error;
  }
  return localSha;
}

/** Checks the staged change, or the change between two commits. */
async function assertNoBlockedPaths(
  work: GitDir,
  host: GitHost,
  options: GitOperationOptions,
  range: readonly string[] = ['--cached'],
): Promise<void> {
  const touchedPaths = parseNameStatusZ(await work.text(['diff', ...range, '--name-status', '-z', '-M']));
  if (touchesGitDir(touchedPaths)) throw blockedPath('patch touches .git');
  const blocked = findBlockedPaths(touchedPaths, [
    ...host.defaultBlockedPaths,
    ...(options.extraBlockedPaths ?? parseCommaList(process.env.GIT_BLOCKED_PATHS)),
  ]);
  if (blocked.length > 0) {
    throw blockedPath(`patch modifies blocked CI/config paths: ${blocked.join(', ')}`);
  }
}

/** Commits the staged change and pushes it to the agent branch. Returns the branch's commit. */
async function publishStaged(
  work: GitDir,
  mirror: GitDir,
  input: PushInput,
  options: GitOperationOptions,
): Promise<string> {
  const { branch, revise } = input;
  const verify = (from: string, sha: string) => assertNoBlockedPaths(work, hostFor(options), options, [from, sha]);
  const localTree = (await work.text(['write-tree'])).trim();
  const existing = (await mirror.text(['ls-remote', '--heads', mirror.cred.url, branch])).trim();
  if (!existing) {
    if (revise) throw branchNotFound(branch);
    await work.commit(input.title);
    const sha = await work.revParse('HEAD');
    await verify(`${sha}^`, sha);
    await work.pushCommit(sha, branch);
    return sha;
  }
  await mirror.fetchHead(branch);
  // Identical tree already pushed (e.g. Temporal activity retry after openChange failure):
  // skip commit/push and proceed directly to idempotent openChange.
  if ((await mirror.revParse('FETCH_HEAD^{tree}')) === localTree) return existing.split(/\s+/)[0];
  if (revise) return commitAndFastForwardPush(work, mirror, input, options, verify);
  throw ApplicationFailure.nonRetryable(`branch ${branch} already exists with different content`, 'BranchExists');
}

/** For text that leaves for the Git host: the Git credential, URL passwords, and tokens by their shape. */
function redactOutgoing(text: string, cred: GitRemoteCredential): string {
  return redactText(redactSecrets(text, cred.redactTokens), []);
}

/** Fills the description from the staged change. Secrets are redacted before truncating. */
async function changeBody(work: GitDir, input: PushInput): Promise<string> {
  const { body = DEFAULT_PR_BODY, summary, verification, workflowId, workflowUrl = workflowId } = input;
  const diffStat = (await work.text(['diff', '--cached', '--stat'])).trimEnd();
  const filled = fillPlaceholders(body, { summary, diffStat, verification, workflowId, workflowUrl });
  return truncateHeadTail(redactOutgoing(filled, work.cred), MAX_PR_BODY_CHARS);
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
export async function pushPatch(input: PushInput, options: GitOperationOptions = {}): Promise<PushResult> {
  const { repo, baseBranch, branch, revise } = input;
  const host = hostFor(options);
  assertPushTarget(repo, branch);

  return withBranchLock(repo, branch, async () => {
    const checkout = revise ? branch : baseBranch;
    const mirror = await openMirror(repo, checkout, options);
    const worktree = {
      name: branch.replace(/[^A-Za-z0-9]/g, '_'),
      branch: checkout,
      reportMissing: revise === true,
    };
    return withWorktree(mirror, options, worktree, async work => {
      const alreadyApplied = await applyPatch(work, input);
      const urls = host.branchUrls(repo, baseBranch, branch);
      const title = redactOutgoing(input.title, work.cred);
      let body = '';
      let sha: string;
      let files: string[];
      if (alreadyApplied) {
        sha = await work.revParse('HEAD');
        files = await work.lines(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']);
      } else {
        await assertNoBlockedPaths(work, host, options);
        files = await work.lines(['diff', '--cached', '--name-only']);
        // Before publishing: the commit empties the index that the diff statistics come from.
        if (!revise) body = await changeBody(work, input);
        sha = await publishStaged(work, mirror, { ...input, title }, options);
      }
      const { changeUrl, changeNumber } = revise
        ? await host.findChange(repo, branch)
        : await host.openChange({ repo, baseBranch, headBranch: branch, title, ...(body ? { body } : {}) });
      return {
        branchUrl: urls.branchUrl,
        compareUrl: urls.compareUrl,
        sha,
        files,
        ...(changeUrl ? { changeUrl } : {}),
        ...(changeNumber !== undefined ? { changeNumber } : {}),
      };
    });
  });
}

/**
 * Counts commits on `targetBranch` that are not on `baseBranch` and whose
 * committer email is the code-agent identity used by `pushPatch`.
 */
export async function countAgentRevisions(
  input: { repo: string; baseBranch: string; targetBranch: string },
  options: GitOperationOptions = {},
): Promise<number> {
  assertAgentBranch(input.targetBranch);
  assertReadable(input.repo, input.baseBranch, options);
  const mirror = await openMirror(input.repo, input.targetBranch, options);
  try {
    const range = `refs/heads/${input.baseBranch}..refs/heads/${input.targetBranch}`;
    const commits = await mirror.lines(['log', '--format=%ce%x09%s', range]);
    // A repository-memory commit is not a revision: it must not use up the revision cap.
    return commits
      .map(line => line.split('\t'))
      .filter(([email, subject]) => email.trim() === AGENT_COMMITTER_EMAIL && subject?.trim() !== MEMORY_COMMIT_TITLE)
      .length;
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
  const host = hostFor(options);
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

export type MemoryFileBlob = { name: string; content: string };

/**
 * Direct children of `.ai-chat/memory/*.md` at `branch` HEAD. Missing
 * directory or invalid names are skipped. Uses the same mirror as `pushPatch`.
 */
export async function listMemoryFiles(
  input: { repo: string; branch: string },
  options: GitOperationOptions = {},
): Promise<MemoryFileBlob[]> {
  const mirror = await openMirror(input.repo, input.branch, options);
  const memoryDir = `refs/heads/${input.branch}:${REPO_MEMORY_DIR}`;
  const listing = await mirror.text(['ls-tree', '-z', memoryDir]).catch(() => '');
  const files: MemoryFileBlob[] = [];
  for (const entry of listing.split('\0')) {
    // "<mode> blob <sha>\t<name>": regular files only, never a symlink or a submodule.
    const name = /^(?:100644|100755) blob [0-9a-f]+\t(.+)$/.exec(entry)?.[1];
    if (!name || !MEMORY_FILE_NAME_RE.test(name)) continue;
    const content = await mirror.text(['show', `${memoryDir}/${name}`], { maxBuffer: 1 << 20 }).catch(() => undefined);
    if (content !== undefined) files.push({ name, content });
  }
  return files;
}

export type CommitMemoryInput = {
  repo: string;
  baseBranch: string;
  branch: string;
  files: MemoryFileBlob[];
  title: string;
};

export type CommitMemoryResult = {
  sha: string;
  files: string[];
  skipped: boolean;
};

/** Writes and stages the files. Returns their repository paths. */
async function stageMemoryFiles(work: GitDir, files: readonly MemoryFileBlob[]): Promise<string[]> {
  const inspect = (rel: string) => lstat(join(work.path, rel)).catch(() => undefined);
  // The branch holds the agent's own changes. A symlink in the memory path must not
  // redirect this write outside the worktree.
  for (const rel of ['.ai-chat', REPO_MEMORY_DIR]) {
    const info = await inspect(rel);
    if (info && !info.isDirectory()) throw blockedPath(`${rel} is not a directory`);
  }
  await mkdir(join(work.path, REPO_MEMORY_DIR), { recursive: true });
  const written: string[] = [];
  for (const file of files) {
    const rel = `${REPO_MEMORY_DIR}/${file.name}`;
    const info = await inspect(rel);
    if (info && !info.isFile()) throw blockedPath(`${rel} is not a regular file`);
    await writeFile(join(work.path, rel), file.content, 'utf8');
    await work.run(['add', '--', rel]);
    written.push(rel);
  }
  return written;
}

/**
 * Writes memory files onto `branch` (fast-forward only) and never opens a new
 * PR/MR or pushes `baseBranch`. Identical trees are a no-op. Existing memory
 * files that are not in `files` are left in place.
 */
export async function commitMemoryFiles(
  input: CommitMemoryInput,
  options: GitOperationOptions = {},
): Promise<CommitMemoryResult> {
  const { repo, baseBranch, branch, files } = input;
  assertAgentBranch(branch);
  if (branch === baseBranch) {
    throw new Error('refusing to write memory to the base branch');
  }
  assertPushTarget(repo, branch);
  if (files.length === 0) {
    return { sha: '', files: [], skipped: true };
  }
  for (const file of files) {
    if (!MEMORY_FILE_NAME_RE.test(file.name)) throw new Error(`bad memory file name: ${file.name}`);
  }

  return withBranchLock(repo, branch, async () => {
    const mirror = await openMirror(repo, branch, options);
    const worktree = { name: `memory_${branch.replace(/[^A-Za-z0-9]/g, '_')}`, branch, reportMissing: true };
    return withWorktree(mirror, options, worktree, async work => {
      const written = await stageMemoryFiles(work, files);
      const staged = await work.lines(['diff', '--cached', '--name-only']);
      if (touchesGitDir(staged)) throw blockedPath('memory commit touches .git');
      const isMemoryFile = (path: string) =>
        path.startsWith(`${REPO_MEMORY_DIR}/`) && !path.slice(REPO_MEMORY_DIR.length + 1).includes('/');
      if (!staged.every(isMemoryFile)) {
        throw blockedPath(`memory commit would touch files outside ${REPO_MEMORY_DIR}/`);
      }
      if (staged.length === 0) return { sha: await work.revParse('HEAD'), files: [], skipped: true };
      const sha = await commitAndFastForwardPush(work, mirror, input, options);
      return { sha, files: written, skipped: false };
    });
  });
}
