/**
 * Token counts that a model server reports beside the total. A count that no
 * answer reported stays absent. It is never filled with 0.
 */
export type TokenDetail = {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
};

const KEYS = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheWriteTokens'] as const;

/** The counts of `value` that are non-negative integers, and nothing else of it. */
export function readTokenDetail(value: unknown): TokenDetail {
  const source = (value ?? {}) as Record<string, unknown>;
  const detail: TokenDetail = {};
  for (const key of KEYS) {
    const count = source[key];
    if (typeof count === 'number' && Number.isInteger(count) && count >= 0) detail[key] = count;
  }
  return detail;
}

export function addTokenDetail(a: TokenDetail, b: TokenDetail): TokenDetail {
  const sum: TokenDetail = {};
  for (const key of KEYS) {
    if (a[key] !== undefined || b[key] !== undefined) sum[key] = (a[key] ?? 0) + (b[key] ?? 0);
  }
  return sum;
}

/** What `total` has more than `before`, for the counts that `total` has. */
export function tokenDetailSince(total: TokenDetail, before: TokenDetail): TokenDetail {
  const used: TokenDetail = {};
  for (const key of KEYS) {
    const count = total[key];
    if (count !== undefined) used[key] = Math.max(0, count - (before[key] ?? 0));
  }
  return used;
}
