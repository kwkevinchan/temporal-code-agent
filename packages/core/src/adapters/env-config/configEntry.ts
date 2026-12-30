import { parsePositiveInt } from './parse';
import {
  DEFAULT_LLM_OAUTH_REFRESH_SKEW_SECONDS,
  DEFAULT_MAX_PATCH_BYTES,
  isTruthyFlag,
  type LlmConfig,
  type LlmOAuthConfig,
} from '../../domain/shared/constants';

export {
  ORCHESTRATOR_QUEUE,
  SANDBOX_QUEUE_PREFIX,
  DEFAULT_MAX_PATCH_BYTES,
  MAX_SPEC_CHARS,
  DEFAULT_LLM_OAUTH_REFRESH_SKEW_SECONDS,
  REPO_MEMORY_DIR,
  MEMORY_FILE_NAME_RE,
  MEMORY_CANDIDATE_REL,
  MEMORY_COMMIT_TITLE,
  MAX_MEMORY_CANDIDATE_CHARS,
  MEMORY_STALE_DAYS,
  AGENT_COMMITTER_NAME,
  AGENT_COMMITTER_EMAIL,
  DEFAULT_MAX_VERIFY_ATTEMPTS,
  DEFAULT_MAX_REVISIONS,
  DEFAULT_HUMAN_ANSWER_TIMEOUT_HOURS,
  MAX_HUMAN_ANSWER_TIMEOUT_HOURS,
  MAX_QUESTION_CHARS,
  DEFAULT_WAIT_TICK_MS,
  MAX_APPROVERS,
  type LlmOAuthConfig,
  type LlmConfig,
  type PatchRef,
  type RunKey,
  type WorkspaceActivityLease,
  type PrepareInput,
  type Prepared,
  type AgentRole,
  type RunAgentInput,
  type SnapshotWorkspaceInput,
  type SnapshotWorkspaceResult,
  type AgentResult,
  type VerifyInput,
  type VerifyStepResult,
  type VerifyResult,
} from '../../domain/shared/constants';
export { sandboxQueue } from '../../domain/shared/rendezvous';
export type {
  SandboxActivityName,
  SandboxFailure,
  SandboxHeartbeatReply,
  SandboxOutcome,
  SandboxTask,
} from '../../domain/shared/sandboxDispatch';
export {
  MAX_PR_TEMPLATE_CHARS,
  MAX_PR_BODY_CHARS,
  PR_TITLE_REL,
  PR_BODY_REL,
  GITLAB_TEMPLATE_DIR,
  GITHUB_TEMPLATE_PATHS,
  shortTitle,
} from '../../domain/shared/changeText';
export { wrapUntrusted } from '../../domain/security/untrustedWrap';
export { parseChangeTextEnv, type ChangeTextSettings } from './changeTextEnv';
export {
  REPO_RE,
  isRepoPath,
  BRANCH_RE,
  AGENT_BRANCH_RE,
  isAgentBranch,
  MEMORY_BRANCH_RE,
  isMemoryBranch,
} from '../../domain/shared/repoPath';

function parseNonNegativeInt(raw: string, message: string): number {
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed)) {
    throw new Error(message);
  }
  return parsed;
}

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

/** Parses SANDBOX_SHARD (defaults to 0 when unset); must be a non-negative integer. */
export function parseSandboxShard(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 0;
  return parseNonNegativeInt(raw, `SANDBOX_SHARD must be a non-negative integer, got "${raw}"`);
}

export function parseMaxPatchBytes(raw: string | undefined): number {
  if (!raw) return DEFAULT_MAX_PATCH_BYTES;
  return parsePositiveInt(raw, 'MAX_PATCH_BYTES');
}

/**
 * Resolves the gzipped workspace snapshot byte limit. Uses `WORKSPACE_SNAPSHOT_MAX_BYTES`
 * when set (may be larger or smaller than `MAX_PATCH_BYTES`), otherwise falls back to
 * `MAX_PATCH_BYTES` (`DEFAULT_MAX_PATCH_BYTES` = 20 MiB).
 */
export function parseSnapshotMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.WORKSPACE_SNAPSHOT_MAX_BYTES;
  if (raw !== undefined && raw.trim() !== '') {
    return parsePositiveInt(raw, 'WORKSPACE_SNAPSHOT_MAX_BYTES');
  }
  return parseMaxPatchBytes(env.MAX_PATCH_BYTES);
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
    const refreshSkewSeconds = oauthSkewRaw
      ? parseNonNegativeInt(
          oauthSkewRaw,
          'LLM_OAUTH_REFRESH_SKEW_SECONDS must be a non-negative integer',
        )
      : DEFAULT_LLM_OAUTH_REFRESH_SKEW_SECONDS;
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

/**
 * `REPO_MEMORY_ENABLED` is off unless it is `true`, `1`, `on`, or `yes`.
 * Off keeps prompts and the successful-push path unchanged aside from the
 * replay marker (the activity returns immediately).
 */
export function repoMemoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyFlag(env.REPO_MEMORY_ENABLED);
}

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
