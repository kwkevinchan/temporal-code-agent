import { createHash } from 'node:crypto';
import type { RunStore } from '../../domain/ledger/ports';
import {
  pruneSettledWriteApprovals,
  readWriteApprovals,
  withRepoAccessPreserved,
  type WriteApprovalRecord,
} from '../../domain/security/approvalRecords';
import { redactText } from '../../domain/security/redact';
import { isRecord } from '../../domain/shared/record';

/** Pending write calls kept on one run. Older terminal rows are left in place. */
export const MAX_PENDING_WRITE_APPROVALS = 16;

/** Redacted canonical arguments above this size are refused, not truncated. */
export const MAX_WRITE_APPROVAL_ARG_CHARS = 4_000;

/** Hash used to match a later call with the approval. Computed on the original arguments. */
export function argumentsHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value ?? {})).digest('hex');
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
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) out[key] = sortValue(value[key]);
  return out;
}

/**
 * Redact, then keep the value only when the canonical form fits the cap.
 * Truncating would make a later identical call fail to match.
 */
function redactArguments(value: unknown, secrets: readonly string[]): { arguments: unknown } | undefined {
  // The approver is told how much of an argument is out of sight.
  const redacted = redactText(canonicalJson(value), secrets, hidden => `[redacted: ${hidden} characters hidden]`);
  if (redacted.length > MAX_WRITE_APPROVAL_ARG_CHARS) return undefined;
  try {
    const parsed: unknown = JSON.parse(redacted);
    return canonicalJson(parsed).length > MAX_WRITE_APPROVAL_ARG_CHARS ? undefined : { arguments: parsed };
  } catch {
    return undefined;
  }
}

export type RecordWriteResult = 'approved' | 'pending' | 'capped' | 'too_large' | 'missing';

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

function withWriteApprovals(extra: Record<string, unknown>, writes: readonly WriteApprovalRecord[]) {
  const writeApprovals = withRepoAccessPreserved(extra, pruneSettledWriteApprovals(writes));
  return { extra: { ...extra, writeApprovals } };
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
  if (!redacted) return 'too_large';
  const hash = argumentsHash(input.arguments);
  return runs.lockRun<RecordWriteResult>(input.runId, async record => {
    if (!record) return { result: 'missing' };
    const list = readWriteApprovals(record.extra);
    const same = sameCall(input, hash);
    if (list.some(item => item.status === 'approved' && same(item))) return { result: 'approved' };
    const pending = list.filter(item => item.status === 'pending');
    if (pending.some(same)) return { result: 'pending' };
    if (pending.length >= MAX_PENDING_WRITE_APPROVALS) return { result: 'capped' };
    list.push({
      id: input.id,
      upstream: input.upstream,
      tool: input.tool,
      arguments: redacted.arguments,
      argsHash: hash,
      requestedAt: new Date(input.now).toISOString(),
      status: 'pending',
    });
    return { result: 'pending', update: withWriteApprovals(record.extra, list) };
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
    return { result: true, update: withWriteApprovals(record.extra, next) };
  });
}
