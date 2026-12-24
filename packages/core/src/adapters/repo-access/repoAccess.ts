import { randomUUID } from 'node:crypto';
import type { BundleDownloadStore, RepoGrantStore, RunRecord, RunStore } from '../../domain/ledger/ports';
import {
  readAddedRepos,
  readRepoAccessRecords,
  readRepoList,
  readWriteApprovals,
  upsertGrantedRepos,
  type RepoAccessRecord,
} from '../../domain/security/approvalRecords';
import { redactText } from '../../domain/security/redact';
import { isRecord } from '../../domain/shared/record';
import { COMMIT_SHA_RE, isValidBranch } from '../../domain/shared/repoPath';
import { isReadable } from '../env-config/repoAllowlistEnv';
import { createGitHostFromEnv } from '../git-host';

/** Built-in MCP tool. Listed only while repository access is enabled. */
export const REPO_ACCESS_TOOL = 'request_repo_access';

/** Branch used when the tool call omits one. */
export const DEFAULT_REPO_BRANCH = 'main';

/** Pending repository requests kept on one run. Rejected rows stay for the whole run. */
export const MAX_PENDING_REPO_ACCESS = 8;

/** Stored request reason, in Unicode code points, after redaction. */
export const MAX_REPO_ACCESS_REASON = 500;

export type RepoAccessToolResult = {
  text: string;
  isError: boolean;
  outcome: 'success' | 'denied' | 'blocked';
};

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

/** Redact, trim, and cap a request reason. Empty becomes undefined. */
export function truncateReason(raw: string, secrets: readonly string[]): string | undefined {
  const redacted = redactText(raw, secrets).trim();
  return Array.from(redacted).slice(0, MAX_REPO_ACCESS_REASON).join('') || undefined;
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
    if (!record || Array.isArray(record.extra.repos) || record.accumulatedKey) return { result: undefined };
    const readable = isReadable(repo) && validateConfiguredRepo(repo) && isValidBranch(branch);
    const alreadyRecorded =
      readable &&
      (await grants?.listRepoGrantsByRun(input.runId))?.some(
        row =>
          row.requester === 'dispatch' && row.decision === 'granted' && row.repo === repo && row.branch === branch,
      );
    if (readable && !alreadyRecorded) {
      await grants?.record({
        runId: record.runId,
        repo,
        branch,
        requester: 'dispatch',
        initiator: record.initiator,
        approver: 'allowlist',
        decision: 'granted',
        reason: null,
        expiresAt: record.expiresAt,
      });
    }
    return { result: undefined, update: { extra: { ...record.extra, repos: readable ? [{ repo, branch }] : [] } } };
  });
}

function reply(outcome: RepoAccessToolResult['outcome'], text: string): RepoAccessToolResult {
  return { text, isError: outcome !== 'success', outcome };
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
  const args = parseToolArgs(input.arguments);
  if (!args || !validateConfiguredRepo(args.repo) || !isValidBranch(args.branch)) {
    return reply('denied', 'Repository or branch is not valid.');
  }
  const { repo, branch } = args;
  const reason = args.reason === undefined ? undefined : truncateReason(args.reason, input.secrets);
  return runs.lockRun<RepoAccessToolResult>(input.runId, async record => {
    if (!record) return { result: reply('denied', 'This run has no run row.') };
    // A run without a list was created before repository access applied to it.
    // Writing a list now would drop its target repository.
    const list = readRepoList(record.extra);
    if (!list) return { result: reply('denied', unsupportedRunMessage()) };
    const requests = readRepoAccessRecords(record.extra);
    const rejected = requests.find(item => item.repo === repo && item.status === 'rejected');
    if (rejected) return { result: reply('denied', rejectedRepoMessage(repo, rejected.decisionReason)) };
    if (list.some(item => item.repo === repo)) return { result: reply('success', alreadyAddedMessage(repo)) };
    if (isReadable(repo)) {
      await grants?.record({
        runId: record.runId,
        repo,
        branch,
        requester: 'agent',
        initiator: null,
        approver: 'allowlist',
        decision: 'granted',
        reason: reason ?? null,
        expiresAt: record.expiresAt,
      });
      return {
        result: reply('success', addedRepoMessage(repo)),
        update: {
          extra: {
            ...record.extra,
            repos: [...list, { repo, branch }],
            // Read and cleared by the workflow after the round, which then runs one more round.
            reposAdded: upsertGrantedRepos(readAddedRepos(record.extra), [{ repo, branch }]),
          },
        },
      };
    }
    const pending = requests.filter(item => item.status === 'pending');
    if (pending.some(item => item.repo === repo && item.branch === branch)) {
      return { result: reply('blocked', needsApprovalMessage(repo)) };
    }
    if (pending.length >= MAX_PENDING_REPO_ACCESS) return { result: reply('blocked', pendingRepoCapMessage()) };
    const row: RepoAccessRecord = {
      id: randomUUID(),
      kind: 'repo-access',
      repo,
      branch,
      ...(reason ? { reason } : {}),
      requestedAt: new Date(input.now).toISOString(),
      status: 'pending',
    };
    return {
      result: reply('blocked', needsApprovalMessage(repo)),
      update: {
        extra: { ...record.extra, writeApprovals: [...readWriteApprovals(record.extra), ...requests, row] },
      },
    };
  });
}

function parseToolArgs(value: unknown): { repo: string; branch: string; reason?: string } | undefined {
  if (!isRecord(value)) return undefined;
  const { repo, branch = DEFAULT_REPO_BRANCH, reason } = value;
  if (typeof repo !== 'string' || typeof branch !== 'string') return undefined;
  if (reason !== undefined && typeof reason !== 'string') return undefined;
  return { repo: repo.trim(), branch: branch.trim(), reason };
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

function bundleBaseCommitKey(repo: string, branch: string): string {
  // PostgreSQL jsonb rejects NUL (\u0000) in any string; newline cannot appear in repo or branch names.
  return `${repo}\n${branch}`;
}

function readBundleBaseCommits(extra: Record<string, unknown> | undefined): Record<string, string> {
  const raw = extra?.bundleBaseCommits;
  if (!isRecord(raw)) return {};
  const valid = Object.entries(raw).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && COMMIT_SHA_RE.test(entry[1]),
  );
  return Object.fromEntries(valid);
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
  if (!COMMIT_SHA_RE.test(baseCommit)) {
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
  if (!COMMIT_SHA_RE.test(baseCommit)) return 'invalid baseCommit';
  const record = await runs.find(runId, { includeExpired: true });
  const allowed = readBundleBaseCommits(record?.extra)[bundleBaseCommitKey(repo, branch)];
  return allowed === baseCommit ? undefined : 'baseCommit is not authorized for this run';
}
