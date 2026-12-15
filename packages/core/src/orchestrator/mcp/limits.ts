import type { McpCallOutcome } from '../store/types';

/** Defaults from the gateway contract. Overridable globally and per upstream. */
export const DEFAULT_MCP_LIMITS = {
  maxCallsPerRun: 30,
  maxResponseBytes: 16 * 1024,
  maxRunBytes: 256 * 1024,
  timeoutMs: 10_000,
} as const;

export type McpLimits = {
  maxCallsPerRun: number;
  maxResponseBytes: number;
  maxRunBytes: number;
  timeoutMs: number;
};

/**
 * Upstream names are a single path segment. `__` is the tool-name separator,
 * so it cannot appear in a name.
 */
export const UPSTREAM_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export const TOOL_PREFIX_SEPARATOR = '__';

/** Hard ceilings so a config file cannot ask the process to buffer unbounded bodies. */
export const MCP_LIMIT_CEILINGS: McpLimits = {
  maxCallsPerRun: 10_000,
  maxResponseBytes: 8 * 1024 * 1024,
  maxRunBytes: 32 * 1024 * 1024,
  timeoutMs: 120_000,
};

export const DEFAULT_MAX_MCP_REQUEST_BYTES = 1024 * 1024;

export const MCP_PROTOCOL_VERSION = '2025-06-18';

export type ToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
};

/**
 * A tool is a write when its name is in `writeTools`, or when the upstream
 * annotations explicitly set `readOnlyHint: false` or `destructiveHint: true`.
 * Missing annotations are not treated as a write: many servers omit them.
 */
export function isWriteTool(
  toolName: string,
  annotations: ToolAnnotations | undefined,
  writeTools: readonly string[],
): boolean {
  if (writeTools.includes(toolName)) return true;
  if (annotations?.readOnlyHint === false) return true;
  if (annotations?.destructiveHint === true) return true;
  return false;
}

/**
 * Whether a tool may be forwarded.
 *
 * A write stays blocked until the caller passes `approved`. That flag means
 * this run has one unused approval for these exact arguments, which the
 * gateway has already consumed. `writeApproval: "off"` never passes it.
 */
export function classifyTool(
  toolName: string,
  annotations: ToolAnnotations | undefined,
  writeTools: readonly string[],
  approved = false,
): 'allow' | 'blocked' {
  if (!isWriteTool(toolName, annotations, writeTools)) return 'allow';
  return approved ? 'allow' : 'blocked';
}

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

export function prefixToolName(upstream: string, tool: string): string {
  return `${upstream}${TOOL_PREFIX_SEPARATOR}${tool}`;
}

/** Split `<upstream>__<tool>` on the first separator. */
export function splitPrefixedToolName(name: string): { upstream: string; tool: string } | undefined {
  const index = name.indexOf(TOOL_PREFIX_SEPARATOR);
  if (index <= 0) return undefined;
  const upstream = name.slice(0, index);
  const tool = name.slice(index + TOOL_PREFIX_SEPARATOR.length);
  if (!UPSTREAM_NAME_RE.test(upstream) || tool.length === 0) return undefined;
  return { upstream, tool };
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
