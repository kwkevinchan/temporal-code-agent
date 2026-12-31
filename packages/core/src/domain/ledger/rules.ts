import type { McpCallOutcome, RepoGrantDecision, RunTrigger } from './ports';
import { addTokenDetail, type TokenDetail } from '../shared/tokenDetail';

/**
 * Which logged rows consume the per-run budget.
 * - Calls: every forwarded attempt (`success`, `error`, `timeout`), an in-flight
 *   `pending` reservation, and `over_limit` only when bytes were actually read
 *   (the response itself was too large). A pre-check rejection is `over_limit`
 *   with bytes 0 and does not add another call.
 * - Bytes: the `bytes` column of those same rows. `pending` is inserted with 0
 *   and updated when the response arrives.
 * `blocked` and `denied` are logged and do not consume the budget.
 */
export function callCountsTowardLimit(outcome: McpCallOutcome, bytes: number): boolean {
  if (outcome === 'success' || outcome === 'error' || outcome === 'timeout' || outcome === 'pending') {
    return true;
  }
  return outcome === 'over_limit' && bytes > 0;
}

/**
 * Decide whether a new call is over budget. The run total is checked against
 * the run-wide limits and this upstream's usage against the upstream limits.
 */
export function limitRejection(
  run: { calls: number; bytes: number },
  upstream: { calls: number; bytes: number },
  limits: { maxCalls: number; maxBytes: number; runMaxCalls?: number; runMaxBytes?: number },
): { reason: 'calls' | 'bytes'; scope: 'run' | 'upstream' } | undefined {
  if (limits.runMaxCalls !== undefined && run.calls >= limits.runMaxCalls) return { reason: 'calls', scope: 'run' };
  if (limits.runMaxBytes !== undefined && run.bytes >= limits.runMaxBytes) return { reason: 'bytes', scope: 'run' };
  if (upstream.calls >= limits.maxCalls) return { reason: 'calls', scope: 'upstream' };
  if (upstream.bytes >= limits.maxBytes) return { reason: 'bytes', scope: 'upstream' };
  return undefined;
}

/**
 * Whether an existing unexpired JTI entry permits an idempotent retry.
 * Only allowed when `runKey` is non-empty and matches the stored `runKey`.
 */
export function isJtiRetryAllowed(existingRunKey: string, runKey: string): boolean {
  return !!runKey && existingRunKey === runKey;
}

/**
 * Computes the next expiry timestamp when extending a run's TTL.
 * Monotonically non-decreasing: never shortens an existing expiry.
 */
export function nextExtendedExpiry(currentExpiresAt: number, ttlMs: number, nowMs: number): number {
  return Math.max(currentExpiresAt, nowMs + ttlMs);
}

/**
 * Adds the token usage of one revoked key to a run total. Repeating the same
 * `key` changes nothing, so activity retries never double-count.
 */
export function addUsageOnce(
  current: { usedTokens: number; accumulatedKey: string | null } & TokenDetail,
  key: string,
  used: number,
  detail: TokenDetail = {},
): { usedTokens: number; accumulatedKey: string } & TokenDetail {
  if (current.accumulatedKey === key) return { usedTokens: current.usedTokens, accumulatedKey: key };
  return { usedTokens: current.usedTokens + used, accumulatedKey: key, ...addTokenDetail(current, detail) };
}

/** Sanitizes a JSONB/unknown upstreams array down to strings only. */
export function normalizeUpstreams(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : [];
}

/** Safely coerces an unknown JSONB value to a plain string-keyed object. */
export function asStringRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

/** Normalizes a persisted trigger string to the `RunTrigger` union. */
export function normalizeRunTrigger(value: unknown): RunTrigger {
  return value === 'user' || value === 'model' ? value : 'automatic';
}

/** Reads a persisted decision. Only the exact value `granted` is a grant, so an unknown value never gives access. */
export function normalizeRepoGrantDecision(value: unknown): RepoGrantDecision {
  return value === 'granted' ? 'granted' : 'rejected';
}

/** True when a run row exists and does not have `owner` as its verified initiator. */
export function hasOtherOwner(
  record: { verified: boolean; initiator: string | null } | undefined,
  owner: string,
): boolean {
  return record !== undefined && (!record.verified || record.initiator !== owner);
}
