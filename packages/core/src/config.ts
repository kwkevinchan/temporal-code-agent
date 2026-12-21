/** Shared by workflows (which cannot read process.env) and both roles. */
export const ORCHESTRATOR_QUEUE = 'code-agent';
export const SANDBOX_QUEUE_PREFIX = 'agent-sandbox-';

function hashScore(key: string, candidate: string): number {
  let h = 0x811c9dc5; // FNV-1a 32-bit
  const combined = `${key}\0${candidate}`;
  for (let i = 0; i < combined.length; i++) {
    h ^= combined.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  // MurmurHash3 fmix32 finalizer for strong avalanche across similar shard names.
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * Rendezvous (HRW) hashing: selects the live sandbox queue with the highest
 * deterministic weight for `workspaceKey`. Adding or removing a sandbox only
 * remaps keys that land on that sandbox.
 */
export function sandboxQueue(workspaceKey: string, sandboxes: readonly string[]): string {
  const unique = Array.from(new Set(sandboxes)).filter(Boolean);
  if (unique.length === 0) {
    throw new Error('No live sandboxes available to select from');
  }
  let best = unique[0];
  let bestScore = hashScore(workspaceKey, best);
  for (let i = 1; i < unique.length; i++) {
    const candidate = unique[i];
    const score = hashScore(workspaceKey, candidate);
    if (score > bestScore || (score === bestScore && candidate < best)) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

/** Parses SANDBOX_SHARD (defaults to 0 when unset); must be a non-negative integer. */
export function parseSandboxShard(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 0;
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed)) {
    throw new Error(`SANDBOX_SHARD must be a non-negative integer, got "${raw}"`);
  }
  return parsed;
}

/** Default max patch size (20 MiB); patches stay out of Temporal workflow history. */
export const DEFAULT_MAX_PATCH_BYTES = 20 * 1024 * 1024;

/** Max `spec` length in workflow input; `readInput` truncates with `truncateHeadTail`. */
export const MAX_SPEC_CHARS = 32_000;

export function parseMaxPatchBytes(raw: string | undefined): number {
  if (!raw) return DEFAULT_MAX_PATCH_BYTES;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`MAX_PATCH_BYTES must be a positive integer, got "${raw}"`);
  }
  return parsed;
}

/**
 * Resolves the gzipped workspace snapshot byte limit. Uses `WORKSPACE_SNAPSHOT_MAX_BYTES`
 * when set (may be larger or smaller than `MAX_PATCH_BYTES`), otherwise falls back to
 * `MAX_PATCH_BYTES` (`DEFAULT_MAX_PATCH_BYTES` = 20 MiB).
 */
export function parseSnapshotMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.WORKSPACE_SNAPSHOT_MAX_BYTES;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new Error(`WORKSPACE_SNAPSHOT_MAX_BYTES must be a positive integer, got "${raw}"`);
    }
    return parsed;
  }
  return parseMaxPatchBytes(env.MAX_PATCH_BYTES);
}

/** Default seconds before expiry to proactively refresh an LLM OAuth access token. */
export const DEFAULT_LLM_OAUTH_REFRESH_SKEW_SECONDS = 60;

export type LlmOAuthConfig = {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scope?: string;
  audience?: string;
  refreshSkewSeconds: number;
};

export type LlmConfig = {
  baseUrl: string;
  /** Present when using static API key authentication (`LLM_API_KEY`). */
  apiKey?: string;
  /** Present when using OAuth 2.0 `client_credentials` (`LLM_OAUTH_*`). */
  oauth?: LlmOAuthConfig;
  model: string;
};

function parseHttpUrl(value: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid http(s) URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${name} must be a valid http(s) URL`);
  }
  return value;
}

function parseRefreshSkewSeconds(raw: string | undefined): number {
  if (!raw) return DEFAULT_LLM_OAUTH_REFRESH_SKEW_SECONDS;
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed)) {
    throw new Error('LLM_OAUTH_REFRESH_SKEW_SECONDS must be a non-negative integer');
  }
  return parsed;
}

/**
 * Reads required LLM upstream configuration from environment variables.
 * Supports either static `LLM_API_KEY` or OAuth 2.0 `client_credentials`
 * (`LLM_OAUTH_*`), mutually exclusive. No vendor defaults are provided;
 * missing or conflicting variables fail fast at startup without echoing secrets.
 */
export function parseLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  const baseUrl = env.LLM_BASE_URL?.trim();
  const apiKey = env.LLM_API_KEY?.trim();
  const model = env.LLM_MODEL?.trim();

  const oauthTokenUrl = env.LLM_OAUTH_TOKEN_URL?.trim();
  const oauthClientId = env.LLM_OAUTH_CLIENT_ID?.trim();
  const oauthClientSecret = env.LLM_OAUTH_CLIENT_SECRET?.trim();
  const oauthScope = env.LLM_OAUTH_SCOPE?.trim();
  const oauthAudience = env.LLM_OAUTH_AUDIENCE?.trim();
  const oauthSkewRaw = env.LLM_OAUTH_REFRESH_SKEW_SECONDS?.trim();

  const hasOAuth = Boolean(
    oauthTokenUrl || oauthClientId || oauthClientSecret || oauthScope || oauthAudience || oauthSkewRaw,
  );

  if (apiKey && hasOAuth) {
    throw new Error(
      'Cannot set both LLM_API_KEY and LLM_OAUTH_* environment variables; choose one LLM authentication mode',
    );
  }

  if (hasOAuth) {
    const missing: string[] = [];
    if (!baseUrl) missing.push('LLM_BASE_URL');
    if (!model) missing.push('LLM_MODEL');
    if (!oauthTokenUrl) missing.push('LLM_OAUTH_TOKEN_URL');
    if (!oauthClientId) missing.push('LLM_OAUTH_CLIENT_ID');
    if (!oauthClientSecret) missing.push('LLM_OAUTH_CLIENT_SECRET');
    if (missing.length > 0) {
      throw new Error(`Missing required LLM environment variable(s): ${missing.join(', ')}`);
    }
    const tokenUrl = parseHttpUrl(oauthTokenUrl!, 'LLM_OAUTH_TOKEN_URL');
    const refreshSkewSeconds = parseRefreshSkewSeconds(oauthSkewRaw);
    const oauth: LlmOAuthConfig = {
      tokenUrl,
      clientId: oauthClientId!,
      clientSecret: oauthClientSecret!,
      ...(oauthScope ? { scope: oauthScope } : {}),
      ...(oauthAudience ? { audience: oauthAudience } : {}),
      refreshSkewSeconds,
    };
    return { baseUrl: baseUrl!, model: model!, oauth };
  }

  const missing: string[] = [];
  if (!baseUrl) missing.push('LLM_BASE_URL');
  if (!apiKey) missing.push('LLM_API_KEY');
  if (!model) missing.push('LLM_MODEL');
  if (missing.length > 0) {
    throw new Error(`Missing required LLM environment variable(s): ${missing.join(', ')}`);
  }
  return { baseUrl: baseUrl!, apiKey: apiKey!, model: model! };
}

export type PatchRef = {
  /** Opaque id in the orchestrator patch store. */
  id: string;
  /** Exact patch size in bytes. */
  bytes: number;
  /** Lowercase hex SHA-256 of the patch bytes. */
  sha256: string;
};

export type RunKey = {
  key: string;
  baseUrl: string;
  /**
   * Present when this run has a usable MCP upstream, or when repository access
   * is enabled (the gateway then serves `request_repo_access` even with no upstreams).
   */
  mcpUrl?: string;
};

/** Repo (`owner/name`) and branch checks shared by the orchestrator and the sandbox. Callers also reject `..`. */
export const REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
const REPO_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

/**
 * Validates a repository path: `owner/name` when `exactSegments` is set (for example `2`),
 * otherwise any multi-segment path `group/.../name` with at least 2 segments.
 * Rejects `.`, `..`, empty segments, leading/trailing `/`, and disallowed characters.
 */
export function isRepoPath(repo: string, exactSegments?: number): boolean {
  const parts = repo.split('/');
  const countOk = exactSegments === undefined || parts.length === exactSegments;
  return parts.length >= 2 && countOk && parts.every(part => part !== '.' && part !== '..' && REPO_SEGMENT_RE.test(part));
}

export const BRANCH_RE = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,99}$/;
/** Agent-owned branches that `pushPatch` and `targetBranch` may write. Callers also reject `..`. */
export const AGENT_BRANCH_RE = /^code-agent\/[A-Za-z0-9._/-]+$/;

/** True when `branch` is a writable `code-agent/*` name (same rule `pushPatch` uses). */
export function isAgentBranch(branch: string): boolean {
  return AGENT_BRANCH_RE.test(branch) && !branch.includes('..');
}

/**
 * Agent branches reserved for memory-only work (`code-agent/memory`,
 * `code-agent/memory-*`, `code-agent/memory/*`). Extraction skips these
 * so a memory commit cannot start another extraction loop.
 */
export const MEMORY_BRANCH_RE = /^code-agent\/memory(?:$|[-/])/;

export function isMemoryBranch(branch: string): boolean {
  return MEMORY_BRANCH_RE.test(branch) && !branch.includes('..');
}

const TRUTHY_ENV = new Set(['true', '1', 'on', 'yes']);

/**
 * `REPO_MEMORY_ENABLED` is off unless it is `true`, `1`, `on`, or `yes`.
 * Off keeps prompts and the successful-push path unchanged aside from the
 * replay marker (the activity returns immediately).
 */
export function repoMemoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return TRUTHY_ENV.has((env.REPO_MEMORY_ENABLED ?? '').trim().toLowerCase());
}

/** Durable repository memory files. Direct children of this directory only. */
export const REPO_MEMORY_DIR = '.ai-chat/memory';
/** File names allowed under `REPO_MEMORY_DIR`. */
export const MEMORY_FILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}\.md$/;
/** Candidate learnings the coder may write; excluded from the patch. */
export const MEMORY_CANDIDATE_REL = '.code-agent/memory.md';
/** Subject of the commit that carries memory files; it is not counted as a revision. */
export const MEMORY_COMMIT_TITLE = 'chore: repository memory';
/** Truncate `.code-agent/memory.md` so it stays a small workflow payload. */
export const MAX_MEMORY_CANDIDATE_CHARS = 8_000;
/** `last_verified` older than this many days (UTC) is stale; exactly this many is not. */
export const MEMORY_STALE_DAYS = 180;

/** Identity `pushPatch` commits with; revision cap counts these committers on `targetBranch`. */
export const AGENT_COMMITTER_NAME = 'code-agent';
export const AGENT_COMMITTER_EMAIL = 'code-agent@users.noreply.github.com';

/**
 * Optional orchestrator lease heartbeat binding passed to long-running sandbox
 * activities so the activity heartbeat timer renews the workspace lease while
 * prepare / agent / verify / snapshot are in flight.
 */
export type WorkspaceActivityLease = {
  heartbeatUrl: string;
  leaseId: string;
  runKey: string;
  intervalMs?: number;
};

export type PrepareInput = {
  workspaceKey: string;
  /** Target repository (`owner/name` or `group/.../name`); optional when `scratch: true`. */
  repo?: string;
  /** Base branch to check out; optional when `scratch: true`. */
  baseBranch?: string;
  taskId: string;
  /** When true and `repo` is omitted, starts from an empty scratch directory. */
  scratch?: boolean;
  /** Optional first-class workspace id associated with this worktree. */
  workspaceId?: string;
  /** When set, downloads and restores the latest gzip workspace snapshot after provisioning. */
  snapshotUrl?: string;
  /** Optional lease heartbeat config renewed while cloning/restoring. */
  workspaceLease?: WorkspaceActivityLease;
  /** When set, the sandbox checks out this branch instead of `baseBranch` (revise mode). */
  checkoutBranch?: string;
  /** For a private repo: the orchestrator serves a one-branch bundle here; the run key is the bearer. */
  bundleUrl?: string;
  runKey?: string;
};
export type Prepared = {
  path: string;
  sha: string;
  /** Restored OpenCode session id when a snapshot containing an exported session was applied. */
  opencodeSessionId?: string;
};

export type AgentRole = 'researcher' | 'coder';

export type RunAgentInput = {
  workspaceKey: string;
  role: AgentRole;
  path: string;
  spec: string;
  llmBaseUrl: string;
  /** Short-lived, good only for the orchestrator proxy; revoked when the run ends. */
  runKey: string;
  /**
   * Orchestrator MCP gateway. Omitted when this run has no usable upstream and
   * repository access is off.
   */
  mcpUrl?: string;
  /** OpenCode session id to resume via `-s <sessionId>` (never `--continue`). */
  sessionId?: string;
  /** When true, fail with `workspace_lost` if `path` does not exist on the sandbox pod. */
  expectExistingWorktree?: boolean;
  /** Optional lease heartbeat config renewed during agent execution. */
  workspaceLease?: WorkspaceActivityLease;
  maxSeconds: number;
};

export type SnapshotWorkspaceInput = {
  workspaceKey: string;
  workspaceId: string;
  leaseId: string;
  path: string;
  snapshotUploadUrl: string;
  runKey: string;
  sessionId?: string;
  repo?: string;
  baseBranch?: string;
  maxBytes?: number;
  /** Optional lease heartbeat config renewed while packing/uploading snapshot. */
  workspaceLease?: WorkspaceActivityLease;
};

export type SnapshotWorkspaceResult = {
  patchRef: PatchRef;
  kind: 'scratch' | 'git';
  repo?: string;
  baseBranch?: string;
  baseCommit?: string;
  opencodeSessionId?: string;
  compression: 'gzip';
  createdAt: number;
};

export const DEFAULT_MAX_VERIFY_ATTEMPTS = 3;
export const DEFAULT_MAX_REVISIONS = 3;

/** Default wait for a human answer; must stay shorter than the 24h workspace GC. */
export const DEFAULT_HUMAN_ANSWER_TIMEOUT_HOURS = 12;
/** Exclusive upper bound for `humanAnswerTimeoutHours` (workspace GC is 24h). */
export const MAX_HUMAN_ANSWER_TIMEOUT_HOURS = 24;
/** Truncate `.code-agent/question.md` so it stays a small workflow payload. */
export const MAX_QUESTION_CHARS = 4_000;
/** Default interval for the optional wait-loop hook. */
export const DEFAULT_WAIT_TICK_MS = 10 * 60 * 1000;
/** Max `approvers` entries on workflow input. */
export const MAX_APPROVERS = 20;

/**
 * Worker env `UPSERT_SEARCH_ATTRIBUTES` (default on). When the Temporal
 * namespace has not registered `ApprovalPending` / `ApprovalGroups` /
 * `ReauthPending`, an upsert fails the workflow task and retries forever, so
 * operators can turn this off.
 */
export function parseUpsertSearchAttributes(raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === '') return true;
  const value = raw.trim().toLowerCase();
  return value !== 'false' && value !== '0' && value !== 'off' && value !== 'no';
}

export type AgentResult = {
  summary: string;
  artifacts: { name: string; description?: string }[];
  /** coder: reference to the patch stored out-of-band on the orchestrator (never in workflow history). */
  patchRef?: PatchRef;
  /**
   * coder: text of `.code-agent/question.md` when the agent asked a human.
   * Optional so existing activity results keep replaying.
   */
  question?: string;
  /**
   * coder: text of `.code-agent/memory.md` when repository memory is on.
   * Optional so existing activity results keep replaying.
   */
  memoryCandidates?: string;
  /** OpenCode session id observed during this run, for cross-step or snapshot resumption. */
  sessionId?: string;
};

export type VerifyInput = {
  workspaceKey: string;
  path: string;
  commands?: string[];
  cwd?: string;
  maxSeconds?: number;
  maxOutputChars?: number;
  workspaceLease?: WorkspaceActivityLease;
};

export type VerifyStepResult = {
  command: string;
  ok: boolean;
  exitCode: number;
  output: string;
};

export type VerifyResult = {
  passed: boolean;
  skipped?: boolean;
  steps: VerifyStepResult[];
  failedCommand?: string;
  errorOutput?: string;
};
