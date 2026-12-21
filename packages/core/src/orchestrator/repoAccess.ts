import { randomUUID } from 'node:crypto';
import { BRANCH_RE } from '../config';
import { createGitHostFromEnv, parseExtraBlockedPaths } from './gitHost';
import { isRepoPath } from './gitHost/common';
import { redactText } from './mcp/redact';
import {
  readRepoAccessRecords,
  readWriteApprovals,
  type RepoAccessRecord,
} from './mcp/writeApproval';
import type { BundleDownloadStore, RepoGrantStore, RunRecord, RunStore } from './store/types';

/** Built-in MCP tool. Listed only while repository access is enabled. */
export const REPO_ACCESS_TOOL = 'request_repo_access';

/** Branch used when the tool call omits one. */
export const DEFAULT_REPO_BRANCH = 'main';

/** Pending repository requests kept on one run. Rejected rows stay for the whole run. */
export const MAX_PENDING_REPO_ACCESS = 8;

/** Stored request reason, in Unicode code points, after redaction. */
export const MAX_REPO_ACCESS_REASON = 500;

const TRUTHY = new Set(['true', '1', 'on', 'yes']);
const REPO_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

export type GrantedRepo = { repo: string; branch: string };

export type RepoAccessToolResult = {
  text: string;
  isError: boolean;
  outcome: 'success' | 'denied' | 'blocked';
};

/**
 * `REPO_ACCESS_ENABLED` is off unless it is `true`, `1`, `on`, or `yes`.
 * Off keeps a single allowlist and does not check a run repository list.
 */
export function repoAccessEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return TRUTHY.has((env.REPO_ACCESS_ENABLED ?? '').trim().toLowerCase());
}

function unique(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function isValidRepoSegment(segment: string): boolean {
  return segment !== '.' && segment !== '..' && REPO_SEGMENT_RE.test(segment);
}

/**
 * Matches a concrete repository path against one allowlist entry:
 * - Exact path (`owner/repo`, `corp/sub/repo`)
 * - Single-level wildcard (`owner/*`, `corp/team/*`): exactly one segment under the prefix
 * - Recursive wildcard (`corp/platform/**`): one or more segments under the prefix
 *
 * Bare wildcards (`*`, `**`, `/*`, `/**`), empty prefixes, middle/partial wildcards
 * (`a/*\/b`, `org/app-*`), and invalid candidate paths (`..`, `//`, leading/trailing `/`)
 * never match.
 */
export function matchesRepoPattern(repo: string, rawPattern: string): boolean {
  if (!isRepoPath(repo)) return false;
  const pattern = rawPattern.trim();
  if (!pattern) return false;
  const patternParts = pattern.split('/');
  if (patternParts.length < 2) return false;

  const last = patternParts[patternParts.length - 1];
  const repoParts = repo.split('/');

  if (last === '*' || last === '**') {
    const prefixParts = patternParts.slice(0, -1);
    if (prefixParts.length === 0 || !prefixParts.every(isValidRepoSegment)) {
      return false;
    }
    const depthOk =
      last === '*'
        ? repoParts.length === prefixParts.length + 1
        : repoParts.length >= prefixParts.length + 1;
    if (!depthOk) return false;
    return prefixParts.every((segment, index) => repoParts[index] === segment);
  }

  if (!patternParts.every(isValidRepoSegment)) return false;
  return repo === pattern;
}

/** Returns true when `repo` matches any allowlist entry in `patterns`. */
export function matchesRepoAllowlist(repo: string, patterns: readonly string[]): boolean {
  if (!isRepoPath(repo)) return false;
  return patterns.some(pattern => matchesRepoPattern(repo, pattern));
}

/**
 * Writable repositories: `GIT_WRITABLE_REPOS` union `GIT_ALLOWED_REPOS`.
 * `GIT_ALLOWED_REPOS` stays an alias of the writable list. When both new
 * variables are unset this is exactly today's allowlist.
 */
export function writableRepos(env: NodeJS.ProcessEnv = process.env): string[] {
  return unique([
    ...parseExtraBlockedPaths(env.GIT_WRITABLE_REPOS),
    ...parseExtraBlockedPaths(env.GIT_ALLOWED_REPOS),
  ]);
}

/** Readable repositories: `GIT_READABLE_REPOS` union the writable list. */
export function readableRepos(env: NodeJS.ProcessEnv = process.env): string[] {
  return unique([...parseExtraBlockedPaths(env.GIT_READABLE_REPOS), ...writableRepos(env)]);
}

export function isWritable(repo: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return matchesRepoAllowlist(repo, writableRepos(env));
}

export function isReadable(repo: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return matchesRepoAllowlist(repo, readableRepos(env));
}

/**
 * Validate `repo` with the configured git host. A host that cannot be
 * constructed (for example GitHub without an app id) rejects the repo.
 */
export function validateConfiguredRepo(repo: string): boolean {
  try {
    return createGitHostFromEnv().validateRepo(repo);
  } catch {
    return false;
  }
}

export function validBranch(branch: string): boolean {
  return BRANCH_RE.test(branch) && !branch.includes('..');
}

/**
 * The run's readable repository list, or undefined when `extra.repos` is not
 * an array. An empty array is a run created with the switch on that has no
 * grants yet. A missing array is a run created before the switch was turned on.
 */
export function readRepoList(extra: Record<string, unknown> | undefined): GrantedRepo[] | undefined {
  const raw = extra?.repos;
  if (!Array.isArray(raw)) return undefined;
  const out: GrantedRepo[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.repo !== 'string' || !rec.repo || typeof rec.branch !== 'string' || !rec.branch) continue;
    out.push({ repo: rec.repo, branch: rec.branch });
  }
  return out;
}

/**
 * Why this bundle download is refused, or undefined when the run may have it.
 * A run with no recorded list may download any readable repository. A granted
 * repository is allowed here even when it is not on the readable allowlist:
 * that list auto-approves, and a human approval is what adds the rest.
 * Being granted does not make a repository writable.
 */
export function bundleDenial(record: RunRecord | undefined, repo: string, branch: string): string | undefined {
  if (!record) return 'run has no repository list';
  const list = readRepoList(record.extra);
  // A run created before the switch was turned on has no list. It keeps the
  // earlier rule: any repository on the readable allowlist.
  if (!list) return isReadable(repo) ? undefined : 'repo not allowed';
  if (!list.some(item => item.repo === repo && item.branch === branch)) {
    return 'repo is not granted to this run';
  }
  return undefined;
}

export function addedRepoMessage(repo: string): string {
  return `Added ${repo}. End this round now; it will be available read-only under the reference directory in the next round.`;
}

export function needsApprovalMessage(repo: string): string {
  return `Access to ${repo} needs approval. The request was recorded. End this round now.`;
}

export function unsupportedRunMessage(): string {
  return 'Repository access is not supported for this run.';
}

export function alreadyAddedMessage(repo: string): string {
  return `Already added ${repo}.`;
}

export function rejectedRepoMessage(repo: string, reason?: string): string {
  return reason ? `Access to ${repo} was rejected: ${reason}.` : `Access to ${repo} was rejected.`;
}

export function pendingRepoCapMessage(): string {
  return `This run already has ${MAX_PENDING_REPO_ACCESS} pending repository access requests. This request was not recorded.`;
}

export const REQUEST_REPO_ACCESS_TOOL = {
  name: REPO_ACCESS_TOOL,
  description:
    'Request read-only access to another repository. Write access cannot be granted. A repository on the readable allowlist is added, and the next round can read it; end the round after that. Anything else is recorded for a person to approve; end the round after that request.',
  inputSchema: {
    type: 'object',
    properties: {
      repo: { type: 'string', description: 'Repository path, for example owner/name.' },
      branch: { type: 'string', description: 'Branch to read. Defaults to main.' },
      reason: { type: 'string', description: 'Why this repository is needed.' },
    },
    required: ['repo'],
  },
} as const;

export function referenceRelativePath(workspaceKey: string, taskId: string, repo: string): string {
  return `refs/${workspaceKey}/${taskId}/${repo.replace(/\//g, '__')}`;
}

/** Redact, trim, and cap a request reason. Empty becomes undefined. */
export function truncateReason(raw: string, secrets: readonly string[]): string | undefined {
  const redacted = redactText(raw, secrets).trim();
  if (!redacted) return undefined;
  const chars = Array.from(redacted);
  if (chars.length <= MAX_REPO_ACCESS_REASON) return redacted;
  return chars.slice(0, MAX_REPO_ACCESS_REASON).join('');
}

function copyRepos(list: readonly GrantedRepo[] | undefined): GrantedRepo[] {
  return (list ?? []).map(item => ({ repo: item.repo, branch: item.branch }));
}

/** Repositories the tool added from the allowlist since the workflow last checked. */
export function readAddedRepos(extra: Record<string, unknown> | undefined): GrantedRepo[] {
  return readRepoList({ repos: extra?.reposAdded }) ?? [];
}

/** Add grants, updating the branch when the same repository is already listed. */
export function upsertGrantedRepos(existing: readonly GrantedRepo[] | undefined, additions: readonly GrantedRepo[]): GrantedRepo[] {
  const list = copyRepos(existing);
  for (const item of additions) {
    const found = list.find(row => row.repo === item.repo);
    if (found) found.branch = item.branch;
    else list.push({ repo: item.repo, branch: item.branch });
  }
  return list;
}

async function recordGrant(
  grants: RepoGrantStore | undefined,
  input: {
    runId: string;
    repo: string;
    branch: string;
    requester: 'dispatch' | 'agent';
    initiator: string | null;
    approver: string;
    decision: 'granted' | 'rejected';
    reason?: string;
    expiresAt: number;
  },
): Promise<void> {
  if (!grants) return;
  if (input.requester === 'dispatch' && input.decision === 'granted') {
    const existing = await grants.listRepoGrantsByRun(input.runId);
    const already = existing.some(
      row =>
        row.requester === 'dispatch' &&
        row.decision === 'granted' &&
        row.repo === input.repo &&
        row.branch === input.branch,
    );
    if (already) return;
  }
  await grants.record({
    runId: input.runId,
    repo: input.repo,
    branch: input.branch,
    requester: input.requester,
    initiator: input.initiator,
    approver: input.approver,
    decision: input.decision,
    reason: input.reason ?? null,
    expiresAt: input.expiresAt,
  });
}

/**
 * On the first key of a run, store `extra.repos`. A later reissue (the run
 * already accumulated a key) and an activity retry (the array is already
 * set) leave the list alone. The target is included only when it is readable.
 * The switch must already be on; this does not write when it is off.
 */
export async function ensureRunRepoList(
  runs: RunStore,
  grants: RepoGrantStore | undefined,
  input: { runId: string; repo: string; branch: string },
): Promise<void> {
  const repo = input.repo.trim();
  const branch = input.branch.trim();
  if (!repo || !branch) return;
  await runs.lockRun(input.runId, async record => {
    if (!record) return { result: undefined };
    if (Array.isArray(record.extra.repos)) return { result: undefined };
    if (record.accumulatedKey) return { result: undefined };
    const readable = isReadable(repo) && validateConfiguredRepo(repo) && validBranch(branch);
    const repos = readable ? [{ repo, branch }] : [];
    if (readable) {
      await recordGrant(grants, {
        runId: record.runId,
        repo,
        branch,
        requester: 'dispatch',
        initiator: record.initiator,
        approver: 'allowlist',
        decision: 'granted',
        expiresAt: record.expiresAt,
      });
    }
    return { result: undefined, update: { extra: { ...record.extra, repos } } };
  });
}

/**
 * Built-in tool body. Does not wait. A readable repository is added under the
 * run lock. Anything else is recorded as a pending `repo-access` request, or
 * reported when it was already rejected or the pending cap is full.
 */
export async function requestRepoAccess(
  runs: RunStore,
  grants: RepoGrantStore | undefined,
  input: {
    runId: string;
    arguments: unknown;
    secrets: readonly string[];
    now: number;
  },
): Promise<RepoAccessToolResult> {
  const args = asArgs(input.arguments);
  if (!args) {
    return { text: 'Repository or branch is not valid.', isError: true, outcome: 'denied' };
  }
  const repo = args.repo.trim();
  const branch = (args.branch ?? DEFAULT_REPO_BRANCH).trim();
  if (!repo || !validateConfiguredRepo(repo) || !branch || !validBranch(branch)) {
    return { text: 'Repository or branch is not valid.', isError: true, outcome: 'denied' };
  }
  const reason = args.reason === undefined ? undefined : truncateReason(args.reason, input.secrets);
  return runs.lockRun<RepoAccessToolResult>(input.runId, async record => {
    if (!record) {
      return { result: { text: 'This run has no run row.', isError: true, outcome: 'denied' as const } };
    }
    // A run without a list was created before repository access applied to it.
    // Writing a list now would drop its target repository.
    if (!readRepoList(record.extra)) {
      return {
        result: { text: unsupportedRunMessage(), isError: true, outcome: 'denied' as const },
      };
    }
    const repoRows = readRepoAccessRecords(record.extra);
    const rejected = repoRows.find(item => item.repo === repo && item.status === 'rejected');
    if (rejected) {
      return {
        result: {
          text: rejectedRepoMessage(repo, rejected.decisionReason),
          isError: true,
          outcome: 'denied' as const,
        },
      };
    }
    const list = readRepoList(record.extra);
    if (list?.some(item => item.repo === repo)) {
      return { result: { text: alreadyAddedMessage(repo), isError: false, outcome: 'success' as const } };
    }
    if (isReadable(repo)) {
      await recordGrant(grants, {
        runId: record.runId,
        repo,
        branch,
        requester: 'agent',
        initiator: null,
        approver: 'allowlist',
        decision: 'granted',
        reason,
        expiresAt: record.expiresAt,
      });
      return {
        result: { text: addedRepoMessage(repo), isError: false, outcome: 'success' as const },
        update: {
          extra: {
            ...record.extra,
            repos: [...copyRepos(list), { repo, branch }],
            // Read and cleared by the workflow after the round, which then runs one more round.
            reposAdded: upsertGrantedRepos(readAddedRepos(record.extra), [{ repo, branch }]),
          },
        },
      };
    }
    const pending = repoRows.filter(item => item.status === 'pending');
    if (pending.some(item => item.repo === repo && item.branch === branch)) {
      return {
        result: { text: needsApprovalMessage(repo), isError: true, outcome: 'blocked' as const },
      };
    }
    if (pending.length >= MAX_PENDING_REPO_ACCESS) {
      return { result: { text: pendingRepoCapMessage(), isError: true, outcome: 'blocked' as const } };
    }
    const row: RepoAccessRecord = {
      id: randomUUID(),
      kind: 'repo-access',
      repo,
      branch,
      ...(reason ? { reason } : {}),
      requestedAt: new Date(input.now).toISOString(),
      status: 'pending',
    };
    const writes = readWriteApprovals(record.extra);
    return {
      result: { text: needsApprovalMessage(repo), isError: true, outcome: 'blocked' as const },
      update: { extra: { ...record.extra, writeApprovals: [...writes, ...repoRows, row] } },
    };
  });
}

function asArgs(
  value: unknown,
): { repo: string; branch?: string; reason?: string } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const rec = value as Record<string, unknown>;
  if (typeof rec.repo !== 'string') return undefined;
  if (rec.branch !== undefined && typeof rec.branch !== 'string') return undefined;
  if (rec.reason !== undefined && typeof rec.reason !== 'string') return undefined;
  return {
    repo: rec.repo,
    ...(typeof rec.branch === 'string' ? { branch: rec.branch } : {}),
    ...(typeof rec.reason === 'string' ? { reason: rec.reason } : {}),
  };
}

export async function authorizeBundleDownload(
  runs: RunStore,
  runId: string,
  repo: string,
  branch: string,
): Promise<string | undefined> {
  const record = await runs.find(runId, { includeExpired: true });
  return bundleDenial(record, repo, branch);
}

/** Audit a successful download. Failures are logged and do not fail the response. */
export async function recordBundleDownload(
  downloads: BundleDownloadStore,
  runs: RunStore,
  runId: string,
  repo: string,
  branch: string,
): Promise<void> {
  try {
    const record = await runs.find(runId, { includeExpired: true });
    const expiresAt = record?.expiresAt ?? Date.now() + 24 * 3600_000;
    await downloads.record({ runId, repo, branch, expiresAt });
  } catch (error) {
    console.error('bundle download audit failed', error instanceof Error ? error.message : error);
  }
}

export async function listGrantedBundleRepos(
  runs: RunStore,
  baseUrl: string,
  runId: string,
): Promise<Array<{ repo: string; branch: string; bundleUrl: string }>> {
  const record = await runs.find(runId, { includeExpired: true });
  const list = readRepoList(record?.extra) ?? [];
  const base = baseUrl.replace(/\/$/, '');
  return list.map(item => ({
    repo: item.repo,
    branch: item.branch,
    bundleUrl: `${base}/bundle/${item.repo}/${encodeURIComponent(item.branch)}`,
  }));
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/;

function bundleBaseCommitKey(repo: string, branch: string): string {
  return `${repo}\0${branch}`;
}

function readBundleBaseCommits(extra: Record<string, unknown> | undefined): Record<string, string> {
  const raw = extra?.bundleBaseCommits;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string' && FULL_SHA_RE.test(value)) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Records the exact `baseCommit` SHA that `sourceFor` authorized for `(runId, repo, branch)`.
 * Stored in `RunStore` so multi-replica orchestrators enforce the same allowlist.
 */
export async function recordAllowedBundleBaseCommit(
  runs: RunStore,
  runId: string,
  repo: string,
  branch: string,
  baseCommit: string,
): Promise<void> {
  if (!FULL_SHA_RE.test(baseCommit)) {
    throw new Error('bad baseCommit');
  }
  const existing = await runs.find(runId, { includeExpired: true });
  if (!existing) {
    await runs.register({
      runId,
      trigger: 'automatic',
      initiator: null,
      verified: false,
      upstreams: [],
      maxTokens: 0,
      ttlMs: 24 * 3600_000,
    });
  }
  await runs.lockRun(runId, async record => {
    if (!record) return { result: undefined };
    const commits = readBundleBaseCommits(record.extra);
    commits[bundleBaseCommitKey(repo, branch)] = baseCommit;
    return {
      result: undefined,
      update: { extra: { ...record.extra, bundleBaseCommits: commits } },
    };
  });
}

/**
 * Returns a denial reason when `baseCommit` does not match the exact SHA
 * recorded server-side for `(runId, repo, branch)`, or `undefined` when allowed.
 */
export async function authorizeBundleBaseCommit(
  runs: RunStore,
  runId: string,
  repo: string,
  branch: string,
  baseCommit: string,
): Promise<string | undefined> {
  if (!FULL_SHA_RE.test(baseCommit)) return 'invalid baseCommit';
  const record = await runs.find(runId, { includeExpired: true });
  if (!record) return 'baseCommit is not authorized for this run';
  const commits = readBundleBaseCommits(record.extra);
  const allowed = commits[bundleBaseCommitKey(repo, branch)];
  if (!allowed || allowed !== baseCommit) {
    return 'baseCommit is not authorized for this run';
  }
  return undefined;
}

