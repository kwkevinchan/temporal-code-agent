import { createHash } from 'node:crypto';
import type { RunStore } from '../store/types';
import { redactText } from './redact';

/** Pending write calls kept on one run. Older terminal rows are left in place. */
export const MAX_PENDING_WRITE_APPROVALS = 16;

/** Redacted canonical arguments above this size are refused, not truncated. */
export const MAX_WRITE_APPROVAL_ARG_CHARS = 4_000;

/** Used and rejected entries kept per run. Pending and approved entries are always kept. */
export const MAX_SETTLED_WRITE_APPROVALS = 20;

export type WriteApprovalStatus = 'pending' | 'approved' | 'rejected' | 'used';

export type WriteApprovalRecord = {
  id: string;
  upstream: string;
  tool: string;
  /** Redacted the same way call-log params are. Never a plaintext token. */
  /** Redacted. For display only; matching uses argsHash. */
  arguments: unknown;
  /** SHA-256 hex of the canonical JSON of the original arguments. */
  argsHash: string;
  requestedAt: string;
  status: WriteApprovalStatus;
  answeredBy?: string;
  reason?: string;
};

export type WriteApprovalView = {
  id: string;
  upstream: string;
  tool: string;
  arguments: unknown;
  requestedAt: string;
};

/** Hash used to match a later call with the approval. Computed on the original arguments. */
export function argumentsHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value ?? {})).digest('hex');
}

/** Drop the oldest used or rejected entries beyond the cap. Order is kept. */
export function pruneSettledWriteApprovals(
  records: readonly WriteApprovalRecord[],
  max = MAX_SETTLED_WRITE_APPROVALS,
): WriteApprovalRecord[] {
  const settled = records.filter(item => item.status === 'used' || item.status === 'rejected');
  let drop = settled.length - max;
  if (drop <= 0) return [...records];
  return records.filter(item => {
    if (drop > 0 && (item.status === 'used' || item.status === 'rejected')) {
      drop -= 1;
      return false;
    }
    return true;
  });
}

export function approvalRequestedMessage(prefixedName: string): string {
  return `Approval requested for "${prefixedName}". End this round now; the call will run after a person approves it.`;
}

export function pendingCapMessage(): string {
  return `This run already has ${MAX_PENDING_WRITE_APPROVALS} pending write approvals. This call was not recorded.`;
}

export function argumentCapMessage(): string {
  return `Tool arguments exceed the ${MAX_WRITE_APPROVAL_ARG_CHARS} character approval record, so this call was not recorded.`;
}

/** Stable JSON so key order does not make the same arguments look different. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value)) ?? 'null';
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) out[key] = sortValue(src[key]);
    return out;
  }
  return value;
}

/**
 * Redact, then keep the value only when the canonical form fits the cap.
 * Truncating would make a later identical call fail to match.
 */
export function redactArguments(
  value: unknown,
  secrets: readonly string[],
): { ok: true; arguments: unknown; key: string } | { ok: false } {
  const redacted = redactText(canonicalJson(value), secrets);
  if (redacted.length > MAX_WRITE_APPROVAL_ARG_CHARS) return { ok: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(redacted);
  } catch {
    return { ok: false };
  }
  const key = canonicalJson(parsed);
  if (key.length > MAX_WRITE_APPROVAL_ARG_CHARS) return { ok: false };
  return { ok: true, arguments: parsed, key };
}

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

export type RepoAccessView = {
  id: string;
  repo: string;
  branch: string;
  reason?: string;
  requestedAt: string;
};

/**
 * Repository-access rows on `extra.writeApprovals`. Entries without `kind`
 * are write approvals and are ignored here.
 */
export function readRepoAccessRecords(extra: Record<string, unknown> | undefined): RepoAccessRecord[] {
  const raw = extra?.writeApprovals;
  if (!Array.isArray(raw)) return [];
  const out: RepoAccessRecord[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.kind !== 'repo-access') continue;
    if (typeof rec.id !== 'string' || typeof rec.repo !== 'string' || typeof rec.branch !== 'string') continue;
    if (typeof rec.requestedAt !== 'string') continue;
    if (rec.status !== 'pending' && rec.status !== 'approved' && rec.status !== 'rejected') continue;
    out.push({
      id: rec.id,
      kind: 'repo-access',
      repo: rec.repo,
      branch: rec.branch,
      requestedAt: rec.requestedAt,
      status: rec.status,
      ...(typeof rec.reason === 'string' && rec.reason ? { reason: rec.reason } : {}),
      ...(typeof rec.answeredBy === 'string' && rec.answeredBy.trim() ? { answeredBy: rec.answeredBy } : {}),
      ...(typeof rec.decisionReason === 'string' && rec.decisionReason ? { decisionReason: rec.decisionReason } : {}),
    });
  }
  return out;
}

export function pendingRepoAccessViews(extra: Record<string, unknown> | undefined): RepoAccessView[] {
  return readRepoAccessRecords(extra)
    .filter(item => item.status === 'pending')
    .map(item => ({
      id: item.id,
      repo: item.repo,
      branch: item.branch,
      requestedAt: item.requestedAt,
      ...(item.reason ? { reason: item.reason } : {}),
    }));
}

/**
 * Keep repository-access rows when a write path replaces `writeApprovals`.
 * With no such rows the returned array is the write list unchanged, so a
 * write-only row stays byte-for-byte what it was.
 */
export function withRepoAccessPreserved(
  extra: Record<string, unknown> | undefined,
  writes: readonly WriteApprovalRecord[],
): Array<WriteApprovalRecord | RepoAccessRecord> {
  const repos = readRepoAccessRecords(extra);
  if (repos.length === 0) return writes as WriteApprovalRecord[];
  return [...writes, ...repos];
}

/** Apply one decision to the pending repository requests from this wait. */
export function applyRepoAccessDecision(
  records: readonly RepoAccessRecord[],
  ids: readonly string[],
  decision: WriteApprovalDecision,
  meta: { reason?: string; answeredBy?: string },
): { records: RepoAccessRecord[]; updated: number; changed: RepoAccessRecord[] } {
  const wanted = new Set(ids);
  let updated = 0;
  const changed: RepoAccessRecord[] = [];
  const next = records.map(record => {
    if (record.status !== 'pending' || !wanted.has(record.id)) return record;
    updated += 1;
    const answeredBy = meta.answeredBy?.trim();
    if (decision === 'approve') {
      const row: RepoAccessRecord = {
        ...record,
        status: 'approved',
        ...(answeredBy ? { answeredBy } : {}),
      };
      changed.push(row);
      return row;
    }
    const decisionReason = meta.reason?.trim();
    const row: RepoAccessRecord = {
      ...record,
      status: 'rejected',
      ...(answeredBy ? { answeredBy } : {}),
      ...(decisionReason ? { decisionReason } : {}),
    };
    changed.push(row);
    return row;
  });
  return { records: next, updated, changed };
}

export function readWriteApprovals(extra: Record<string, unknown> | undefined): WriteApprovalRecord[] {
  const raw = extra?.writeApprovals;
  if (!Array.isArray(raw)) return [];
  const out: WriteApprovalRecord[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.kind === 'repo-access') continue;
    if (typeof rec.id !== 'string' || typeof rec.upstream !== 'string' || typeof rec.tool !== 'string') continue;
    if (typeof rec.requestedAt !== 'string') continue;
    if (typeof rec.argsHash !== 'string' || !rec.argsHash) continue;
    if (rec.status !== 'pending' && rec.status !== 'approved' && rec.status !== 'rejected' && rec.status !== 'used') {
      continue;
    }
    out.push({
      id: rec.id,
      upstream: rec.upstream,
      tool: rec.tool,
      arguments: rec.arguments === undefined ? {} : rec.arguments,
      argsHash: rec.argsHash,
      requestedAt: rec.requestedAt,
      status: rec.status,
      ...(typeof rec.answeredBy === 'string' && rec.answeredBy.trim() ? { answeredBy: rec.answeredBy } : {}),
      ...(typeof rec.reason === 'string' && rec.reason ? { reason: rec.reason } : {}),
    });
  }
  return out;
}

export function pendingWriteViews(extra: Record<string, unknown> | undefined): WriteApprovalView[] {
  return readWriteApprovals(extra)
    .filter(item => item.status === 'pending')
    .map(item => ({
      id: item.id,
      upstream: item.upstream,
      tool: item.tool,
      arguments: item.arguments,
      requestedAt: item.requestedAt,
    }));
}

export type WriteApprovalDecision = 'approve' | 'reject';

/** Apply one decision to the pending ids from this wait. Other rows stay as they are. */
export function applyWriteDecision(
  records: readonly WriteApprovalRecord[],
  ids: readonly string[],
  decision: WriteApprovalDecision,
  meta: { reason?: string; answeredBy?: string },
): { records: WriteApprovalRecord[]; updated: number } {
  const wanted = new Set(ids);
  let updated = 0;
  const next = records.map(record => {
    if (record.status !== 'pending' || !wanted.has(record.id)) return record;
    updated += 1;
    const answeredBy = meta.answeredBy?.trim();
    if (decision === 'approve') {
      return {
        id: record.id,
        upstream: record.upstream,
        tool: record.tool,
        arguments: record.arguments,
        argsHash: record.argsHash,
        requestedAt: record.requestedAt,
        status: 'approved' as const,
        ...(answeredBy ? { answeredBy } : {}),
      };
    }
    const reason = meta.reason?.trim();
    return {
      id: record.id,
      upstream: record.upstream,
      tool: record.tool,
      arguments: record.arguments,
      argsHash: record.argsHash,
      requestedAt: record.requestedAt,
      status: 'rejected' as const,
      ...(answeredBy ? { answeredBy } : {}),
      ...(reason ? { reason } : {}),
    };
  });
  return { records: pruneSettledWriteApprovals(next), updated };
}

export type RecordWriteResult =
  | { kind: 'approved' }
  | { kind: 'forward' }
  | { kind: 'pending' }
  | { kind: 'capped' }
  | { kind: 'too_large' }
  | { kind: 'missing' };

type WriteCallInput = {
  runId: string;
  upstream: string;
  tool: string;
  arguments: unknown;
  secrets: readonly string[];
  now: number;
  id: string;
};

function sameCall(input: { upstream: string; tool: string }, hash: string) {
  return (item: WriteApprovalRecord) =>
    item.upstream === input.upstream && item.tool === input.tool && item.argsHash === hash;
}

/**
 * Under the run lock: report an unused identical approval without consuming
 * it, or record a pending request. A pending duplicate is not stored again.
 * The caller reserves budget, then consumes the approval with
 * {@link consumeWriteApproval}.
 */
export async function findOrRecordWriteApproval(
  runs: RunStore,
  input: WriteCallInput,
): Promise<RecordWriteResult> {
  const redacted = redactArguments(input.arguments, input.secrets);
  if (!redacted.ok) return { kind: 'too_large' };
  const hash = argumentsHash(input.arguments);
  return runs.lockRun<RecordWriteResult>(input.runId, async record => {
    if (!record) return { result: { kind: 'missing' } };
    const list = readWriteApprovals(record.extra);
    const same = sameCall(input, hash);
    if (list.some(item => item.status === 'approved' && same(item))) {
      return { result: { kind: 'approved' as const } };
    }
    if (list.some(item => item.status === 'pending' && same(item))) {
      return { result: { kind: 'pending' as const } };
    }
    if (list.filter(item => item.status === 'pending').length >= MAX_PENDING_WRITE_APPROVALS) {
      return { result: { kind: 'capped' as const } };
    }
    const requestedAt = new Date(input.now).toISOString();
    list.push({
      id: input.id,
      upstream: input.upstream,
      tool: input.tool,
      arguments: redacted.arguments,
      argsHash: hash,
      requestedAt,
      status: 'pending',
    });
    return {
      result: { kind: 'pending' as const },
      update: {
        extra: { ...record.extra, writeApprovals: withRepoAccessPreserved(record.extra, pruneSettledWriteApprovals(list)) },
      },
    };
  });
}

/**
 * Under the run lock: consume one unused identical approval. Returns false
 * when none is left, for example because a concurrent call used it.
 */
export async function consumeWriteApproval(
  runs: RunStore,
  input: { runId: string; upstream: string; tool: string; arguments: unknown },
): Promise<boolean> {
  const hash = argumentsHash(input.arguments);
  return runs.lockRun<boolean>(input.runId, async record => {
    if (!record) return { result: false };
    const list = readWriteApprovals(record.extra);
    const same = sameCall(input, hash);
    const approved = list.find(item => item.status === 'approved' && same(item));
    if (!approved) return { result: false };
    const next = list.map(item => (item === approved ? { ...item, status: 'used' as const } : item));
    return {
      result: true,
      update: {
        extra: { ...record.extra, writeApprovals: withRepoAccessPreserved(record.extra, pruneSettledWriteApprovals(next)) },
      },
    };
  });
}

/**
 * Under the run lock: consume one unused identical approval, or record a
 * pending request. A pending duplicate is not stored again.
 */
export async function recordOrConsumeWriteApproval(
  runs: RunStore,
  input: {
    runId: string;
    upstream: string;
    tool: string;
    arguments: unknown;
    secrets: readonly string[];
    now: number;
    id: string;
  },
): Promise<RecordWriteResult> {
  const redacted = redactArguments(input.arguments, input.secrets);
  if (!redacted.ok) return { kind: 'too_large' };
  return runs.lockRun<RecordWriteResult>(input.runId, async record => {
    if (!record) return { result: { kind: 'missing' } };
    const list = readWriteApprovals(record.extra);
    const same = sameCall(input, argumentsHash(input.arguments));
    const approved = list.find(item => item.status === 'approved' && same(item));
    if (approved) {
      const next = list.map(item => (item === approved ? { ...item, status: 'used' as const } : item));
      return {
        result: { kind: 'forward' as const },
        update: {
          extra: { ...record.extra, writeApprovals: withRepoAccessPreserved(record.extra, pruneSettledWriteApprovals(next)) },
        },
      };
    }
    if (list.some(item => item.status === 'pending' && same(item))) {
      return { result: { kind: 'pending' as const } };
    }
    if (list.filter(item => item.status === 'pending').length >= MAX_PENDING_WRITE_APPROVALS) {
      return { result: { kind: 'capped' as const } };
    }
    const requestedAt = new Date(input.now).toISOString();
    list.push({
      id: input.id,
      upstream: input.upstream,
      tool: input.tool,
      arguments: redacted.arguments,
      argsHash: argumentsHash(input.arguments),
      requestedAt,
      status: 'pending',
    });
    return {
      result: { kind: 'pending' as const },
      update: {
        extra: { ...record.extra, writeApprovals: withRepoAccessPreserved(record.extra, pruneSettledWriteApprovals(list)) },
      },
    };
  });
}
