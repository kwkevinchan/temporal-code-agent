/** Shared by workflows (which cannot read process.env) and both roles. */
export const ORCHESTRATOR_QUEUE = 'code-agent';
export const SANDBOX_QUEUE_PREFIX = 'agent-sandbox-';

/** Default max patch size (20 MiB); patches stay out of Temporal workflow history. */
export const DEFAULT_MAX_PATCH_BYTES = 20 * 1024 * 1024;

/** Max `spec` length in workflow input; `readInput` truncates with `truncateHeadTail`. */
export const MAX_SPEC_CHARS = 32_000;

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
  /** coder: pull request template from the workflow input. */
  prTemplate?: string;
  /** coder: pull request template file in the target repository. */
  prTemplatePath?: string;
  /** coder: the run revises an existing PR/MR, whose description stays. Only the title is asked for. */
  skipPrBody?: boolean;
  /** An `agent` step without `publishPr`: nothing is pushed after the run. */
  noPullRequest?: boolean;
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
  /** SHA-256 of a patch that was pushed. A worktree with exactly that diff keeps no changes. */
  pushedPatchSha256?: string;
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

/** Token limit of one attempt of a code agent run, unless CODE_AGENT_MAX_TOKENS_PER_ATTEMPT sets another one. */
export const DEFAULT_CODE_AGENT_MAX_TOKENS_PER_ATTEMPT = 200_000;
/** The run counters are 32-bit integers, so an unlimited count ends here. */
export const MAX_RUN_COUNT = 2_147_483_647;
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
  /** coder: text of `.code-agent/pr-title.txt`. */
  prTitle?: string;
  /** coder: text of `.code-agent/pr-body.md`. */
  prBody?: string;
  /** coder: the template that applies, when the agent wrote no description. */
  prTemplate?: string;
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

const TRUTHY_FLAGS = new Set(['true', '1', 'on', 'yes']);

/** True when a flag string (trimmed, case-insensitive) is one of `true`, `1`, `on`, or `yes`. */
export function isTruthyFlag(raw: string | undefined): boolean {
  return TRUTHY_FLAGS.has((raw ?? '').trim().toLowerCase());
}

/** Splits a comma-separated string into trimmed non-empty entries. */
export function parseCommaList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);
}
