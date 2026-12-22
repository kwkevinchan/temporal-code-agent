import { isRecord } from '../shared/record';

/** Used and rejected entries kept per run. Pending and approved entries are always kept. */
export const MAX_SETTLED_WRITE_APPROVALS = 20;

export type WriteApprovalStatus = 'pending' | 'approved' | 'rejected' | 'used';

export type WriteApprovalRecord = {
  id: string;
  upstream: string;
  tool: string;
  /** Redacted. For display only; matching uses argsHash. */
  arguments: unknown;
  /** SHA-256 hex of the canonical JSON of the original arguments. */
  argsHash: string;
  requestedAt: string;
  status: WriteApprovalStatus;
  answeredBy?: string;
  reason?: string;
};

export type WriteApprovalView = Pick<WriteApprovalRecord, 'id' | 'upstream' | 'tool' | 'arguments' | 'requestedAt'>;

export type RepoAccessStatus = 'pending' | 'approved' | 'rejected';

/** A repository-access request stored beside write approvals. `kind` distinguishes it. */
export type RepoAccessRecord = {
  id: string;
  kind: 'repo-access';
  repo: string;
  branch: string;
  /** Why the agent asked. Redacted. Not the human's decision. */
  reason?: string;
  requestedAt: string;
  status: RepoAccessStatus;
  answeredBy?: string;
  /** Why a person or a timeout rejected the request. */
  decisionReason?: string;
};

export type RepoAccessView = Pick<RepoAccessRecord, 'id' | 'repo' | 'branch' | 'reason' | 'requestedAt'>;

export type WriteApprovalDecision = 'approve' | 'reject';
export type DecisionMeta = { reason?: string; answeredBy?: string };

export type GrantedRepo = { repo: string; branch: string };

/** The JSON object stored on a run row. */
type RunExtra = Record<string, unknown> | undefined;

function storedRows(raw: unknown): Record<string, unknown>[] {
  return Array.isArray(raw) ? raw.filter(isRecord) : [];
}

const isText = (value: unknown): value is string => typeof value === 'string';

/**
 * Repository-access rows on `extra.writeApprovals`. Entries without `kind`
 * are write approvals and are ignored here.
 */
export function readRepoAccessRecords(extra: RunExtra): RepoAccessRecord[] {
  const out: RepoAccessRecord[] = [];
  for (const { kind, id, repo, branch, requestedAt, status, ...rest } of storedRows(extra?.writeApprovals)) {
    if (kind !== 'repo-access') continue;
    if (!isText(id) || !isText(repo) || !isText(branch) || !isText(requestedAt)) continue;
    if (status !== 'pending' && status !== 'approved' && status !== 'rejected') continue;
    out.push({
      id,
      kind,
      repo,
      branch,
      requestedAt,
      status,
      ...(isText(rest.reason) && rest.reason ? { reason: rest.reason } : {}),
      ...(isText(rest.answeredBy) && rest.answeredBy.trim() ? { answeredBy: rest.answeredBy } : {}),
      ...(isText(rest.decisionReason) && rest.decisionReason ? { decisionReason: rest.decisionReason } : {}),
    });
  }
  return out;
}

export function readWriteApprovals(extra: RunExtra): WriteApprovalRecord[] {
  const out: WriteApprovalRecord[] = [];
  for (const { kind, id, upstream, tool, argsHash, requestedAt, status, ...rest } of storedRows(extra?.writeApprovals)) {
    if (kind === 'repo-access') continue;
    if (!isText(id) || !isText(upstream) || !isText(tool) || !isText(requestedAt)) continue;
    if (!isText(argsHash) || !argsHash) continue;
    if (status !== 'pending' && status !== 'approved' && status !== 'rejected' && status !== 'used') continue;
    out.push({
      id,
      upstream,
      tool,
      arguments: rest.arguments === undefined ? {} : rest.arguments,
      argsHash,
      requestedAt,
      status,
      ...(isText(rest.answeredBy) && rest.answeredBy.trim() ? { answeredBy: rest.answeredBy } : {}),
      ...(isText(rest.reason) && rest.reason ? { reason: rest.reason } : {}),
    });
  }
  return out;
}

export function pendingRepoAccessViews(extra: RunExtra): RepoAccessView[] {
  return readRepoAccessRecords(extra)
    .filter(item => item.status === 'pending')
    .map(({ id, repo, branch, requestedAt, reason }) => ({
      id,
      repo,
      branch,
      requestedAt,
      ...(reason ? { reason } : {}),
    }));
}

export function pendingWriteViews(extra: RunExtra): WriteApprovalView[] {
  return readWriteApprovals(extra)
    .filter(item => item.status === 'pending')
    .map(({ id, upstream, tool, arguments: args, requestedAt }) => ({
      id,
      upstream,
      tool,
      arguments: args,
      requestedAt,
    }));
}

/** Drop the oldest used or rejected entries beyond the cap. Order is kept. */
export function pruneSettledWriteApprovals(
  records: readonly WriteApprovalRecord[],
  max = MAX_SETTLED_WRITE_APPROVALS,
): WriteApprovalRecord[] {
  const isSettled = (item: WriteApprovalRecord) => item.status === 'used' || item.status === 'rejected';
  const settled = records.filter(isSettled);
  const dropped = new Set(settled.slice(0, Math.max(0, settled.length - max)));
  return records.filter(item => !dropped.has(item));
}

/**
 * Keep repository-access rows when a write path replaces `writeApprovals`.
 * With no such rows the returned array is the write list unchanged, so a
 * write-only row stays byte-for-byte what it was.
 */
export function withRepoAccessPreserved(
  extra: RunExtra,
  writes: readonly WriteApprovalRecord[],
): Array<WriteApprovalRecord | RepoAccessRecord> {
  return [...writes, ...readRepoAccessRecords(extra)];
}

/** Applies one decision to the pending rows named by `ids`. Other rows stay as they are. */
function decidePending<T extends WriteApprovalRecord | RepoAccessRecord>(
  records: readonly T[],
  ids: readonly string[],
  decision: WriteApprovalDecision,
  meta: DecisionMeta,
  reasonField: 'reason' | 'decisionReason',
): { records: T[]; changed: T[] } {
  const answeredBy = meta.answeredBy?.trim();
  const reason = decision === 'reject' ? meta.reason?.trim() : undefined;
  const changed: T[] = [];
  const next = records.map(record => {
    if (record.status !== 'pending' || !ids.includes(record.id)) return record;
    const decided: T = {
      ...record,
      status: decision === 'approve' ? 'approved' : 'rejected',
      ...(answeredBy ? { answeredBy } : {}),
      ...(reason ? { [reasonField]: reason } : {}),
    };
    changed.push(decided);
    return decided;
  });
  return { records: next, changed };
}

export function applyRepoAccessDecision(
  records: readonly RepoAccessRecord[],
  ids: readonly string[],
  decision: WriteApprovalDecision,
  meta: DecisionMeta,
): { records: RepoAccessRecord[]; updated: number; changed: RepoAccessRecord[] } {
  const decided = decidePending(records, ids, decision, meta, 'decisionReason');
  return { ...decided, updated: decided.changed.length };
}

export function applyWriteDecision(
  records: readonly WriteApprovalRecord[],
  ids: readonly string[],
  decision: WriteApprovalDecision,
  meta: DecisionMeta,
): { records: WriteApprovalRecord[]; updated: number } {
  const decided = decidePending(records, ids, decision, meta, 'reason');
  return { records: pruneSettledWriteApprovals(decided.records), updated: decided.changed.length };
}

/**
 * The run's readable repository list, or undefined when `extra.repos` is not
 * an array. An empty array is a run created with the switch on that has no
 * grants yet. A missing array is a run created before the switch was turned on.
 */
export function readRepoList(extra: RunExtra): GrantedRepo[] | undefined {
  if (!Array.isArray(extra?.repos)) return undefined;
  const out: GrantedRepo[] = [];
  for (const { repo, branch } of storedRows(extra.repos)) {
    if (isText(repo) && repo && isText(branch) && branch) out.push({ repo, branch });
  }
  return out;
}

/** Repositories the tool added from the allowlist since the workflow last checked. */
export function readAddedRepos(extra: RunExtra): GrantedRepo[] {
  return readRepoList({ repos: extra?.reposAdded }) ?? [];
}

/** Add grants, updating the branch when the same repository is already listed. */
export function upsertGrantedRepos(
  existing: readonly GrantedRepo[] | undefined,
  additions: readonly GrantedRepo[],
): GrantedRepo[] {
  const branches = new Map([...(existing ?? []), ...additions].map(({ repo, branch }) => [repo, branch]));
  return Array.from(branches, ([repo, branch]) => ({ repo, branch }));
}
