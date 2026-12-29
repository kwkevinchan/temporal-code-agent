import { isSafeTemplatePath, MAX_PR_TEMPLATE_CHARS } from '../shared/changeText';
import {
  MAX_APPROVERS,
  MAX_HUMAN_ANSWER_TIMEOUT_HOURS,
  MAX_SPEC_CHARS,
  type AgentRole,
} from '../shared/constants';
import { BRANCH_RE, isAgentBranch, sha256Hex } from '../shared/repoPath';
import { truncateHeadTail } from '../shared/truncate';
import { isWorkspaceId, isWorkspaceLeaseId, type WorkspaceRunInput } from '../workspace/types';

/**
 * Neutral delegation metadata supplied by an upstream caller (such as a
 * delegation workflow or orchestrator gateway).
 */
export type DelegationEnvelope = {
  /** Entity reference or subject of the user who requested the run. */
  requestedBy?: string;
  /** Entity reference or subject of the user who approved the run. */
  approvedBy?: string;
  /** Short-lived signed grant verified by orchestrator.verifyGrant. */
  grant?: string;
  /**
   * Encrypted user-authorization ticket (JWE ciphertext, never plaintext).
   * Consumed only by the orchestrator's token exchange service.
   */
  ticket?: string;
};

export type CodeAgentInput = {
  role: AgentRole;
  /** Optional in the workflow input: `readInput` derives it from the workflow ID when it is omitted. */
  workspaceKey: string;
  /** Target repository; empty string when running in scratch-only mode (`workspace.scratch: true`). */
  repo: string;
  /** Base branch; empty string when running in scratch-only mode (`workspace.scratch: true`). */
  baseBranch: string;
  spec: string;
  /** Optional neutral delegation metadata, grant, and encrypted user ticket. */
  delegation?: DelegationEnvelope;
  /** Optional first-class workspace binding, parent-delegated lease, or scratch mode. */
  workspace?: WorkspaceRunInput;
  /** Optional shell commands for the workflow verify step; overrides .code-agent.json and auto-detection. */
  verifyCommands?: string[];
  /** Optional repo-relative working directory for verify commands. */
  verifyCwd?: string;
  /** Maximum runAgent -> verify attempts for coder runs (default 3, max 10). */
  maxVerifyAttempts?: number;
  /** Existing `code-agent/*` branch to revise instead of opening a new PR. */
  targetBranch?: string;
  /** Max code-agent commits on `targetBranch` not in `baseBranch` (default 3, max 10). */
  maxRevisions?: number;
  /**
   * Who may answer a human wait (`group:` or `user:` refs). Copied to the
   * `ApprovalGroups` search attribute when the run waits.
   */
  approvers?: string[];
  /** Override the 12h human-answer wait; must be > 0 and < 24. */
  humanAnswerTimeoutHours?: number;
  /** Title of the commit and of the pull or merge request. */
  prTitle?: string;
  /** Inline description template. It wins over `prTemplatePath`. */
  prTemplate?: string;
  /** Description template file, relative to the root of the target repository. */
  prTemplatePath?: string;
};

const REQUIRED_FIELDS = ['role', 'spec'] as const;
const REPO_FIELDS = ['repo', 'baseBranch'] as const;
const MAX_ALLOWED_VERIFY_ATTEMPTS = 10;
const MAX_ALLOWED_REVISIONS = 10;
const WORKSPACE_KEY_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_WORKSPACE_KEY_CHARS = 63;
const WORKSPACE_KEY_HASH_CHARS = 8;

/** Uses only the workflow ID, so that a replay gets the same key. */
function deriveWorkspaceKey(workflowId: string): string {
  const slug = workflowId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '');
  const hash = () => sha256Hex(workflowId).slice(0, WORKSPACE_KEY_HASH_CHARS);
  if (!slug) return `wf-${hash()}`;
  if (slug.length <= MAX_WORKSPACE_KEY_CHARS) return slug;
  // The hash keeps long IDs with the same prefix apart.
  return `${slug.slice(0, MAX_WORKSPACE_KEY_CHARS - WORKSPACE_KEY_HASH_CHARS - 1)}-${hash()}`;
}

function parseWorkspaceKey(value: unknown): string {
  if (typeof value !== 'string' || !WORKSPACE_KEY_RE.test(value)) {
    throw new Error(`workspaceKey must match ${WORKSPACE_KEY_RE.source}`);
  }
  return value;
}

function optional<T>(value: unknown, parse: (value: unknown) => T): T | undefined {
  if (value === undefined) return undefined;
  return parse(value);
}

function asPlainObject(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(message);
  }
  return value as Record<string, unknown>;
}

function requireText(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be a non-empty string`);
  return value;
}

function requireBoundedInt(value: unknown, name: string, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer between 1 and ${max}`);
  }
  return value;
}

function parseDelegation(value: unknown): DelegationEnvelope {
  const rec = asPlainObject(value, 'delegation must be an object');
  const out: DelegationEnvelope = {};
  for (const key of ['requestedBy', 'approvedBy', 'grant', 'ticket'] as const) {
    if (rec[key] === undefined) continue;
    if (typeof rec[key] !== 'string') {
      throw new Error(`delegation.${key} must be a string`);
    }
    const trimmed = (rec[key] as string).trim();
    if (trimmed) out[key] = trimmed;
  }
  return out;
}

function parseWorkspaceInput(value: unknown): WorkspaceRunInput {
  const rec = asPlainObject(value, 'workspace must be an object');
  const out: WorkspaceRunInput = {};
  if (rec.workspaceId !== undefined) {
    if (typeof rec.workspaceId !== 'string' || !isWorkspaceId(rec.workspaceId.trim())) {
      throw new Error('workspace.workspaceId must be a valid workspace id (ws-<32 hex>)');
    }
    out.workspaceId = rec.workspaceId.trim();
  }
  if (rec.leaseId !== undefined) {
    if (typeof rec.leaseId !== 'string' || !isWorkspaceLeaseId(rec.leaseId.trim())) {
      throw new Error('workspace.leaseId must be a valid lease id (lease-<32 hex>)');
    }
    if (!out.workspaceId) {
      throw new Error('workspace.leaseId requires workspace.workspaceId');
    }
    out.leaseId = rec.leaseId.trim();
  }
  if (rec.scratch !== undefined) {
    if (typeof rec.scratch !== 'boolean') {
      throw new Error('workspace.scratch must be a boolean');
    }
    out.scratch = rec.scratch;
  }
  if (rec.sessionId !== undefined) {
    if (typeof rec.sessionId !== 'string' || !rec.sessionId.trim()) {
      throw new Error('workspace.sessionId must be a non-empty string');
    }
    out.sessionId = rec.sessionId.trim();
  }
  if (rec.existingHandle !== undefined) {
    const h = asPlainObject(rec.existingHandle, 'workspace.existingHandle must be an object');
    if (
      typeof h.id !== 'string' ||
      !h.id.trim() ||
      typeof h.path !== 'string' ||
      !h.path.trim() ||
      typeof h.sha !== 'string'
    ) {
      throw new Error('workspace.existingHandle must include non-empty id, path, and string sha');
    }
    out.existingHandle = {
      id: h.id.trim(),
      path: h.path.trim(),
      sha: h.sha,
      ...(typeof h.sandboxQueue === 'string' && h.sandboxQueue.trim()
        ? { sandboxQueue: h.sandboxQueue.trim() }
        : {}),
    };
  }
  if (out.leaseId) {
    if (!out.existingHandle || !out.existingHandle.sandboxQueue) {
      throw new Error(
        'workspace.leaseId requires workspace.existingHandle with id, path, sha, and sandboxQueue',
      );
    }
  }
  return out;
}

/**
 * Validates and normalizes the structured workflow input object (`args[0]`).
 */
export function readInput(args: unknown[], workflowId: string): CodeAgentInput {
  const body = asPlainObject(args[0], 'The workflow input must be a JSON object.');
  const workspace = optional(body.workspace, parseWorkspaceInput);
  const scratchOnly = workspace?.scratch === true && !body.repo && !body.baseBranch;
  const fieldsToCheck = scratchOnly ? REQUIRED_FIELDS : [...REQUIRED_FIELDS, ...REPO_FIELDS];
  const missing = fieldsToCheck.filter(key => typeof body[key] !== 'string' || !body[key]);
  if (missing.length > 0) throw new Error(`Missing input: ${missing.join(', ')}`);
  const role: AgentRole | undefined =
    body.role === 'researcher' || body.role === 'coder' ? body.role : undefined;
  if (role === undefined) throw new Error('role must be "researcher" or "coder"');

  const workspaceKey = optional(body.workspaceKey, parseWorkspaceKey) ?? deriveWorkspaceKey(workflowId);
  const delegation = optional(body.delegation, parseDelegation);
  const verifyCommands = optional(body.verifyCommands, value => {
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      !value.every(command => typeof command === 'string' && command.trim().length > 0)
    ) {
      throw new Error('verifyCommands must be a non-empty array of non-empty strings');
    }
    return value.map(command => command.trim());
  });
  const verifyCwd = optional(body.verifyCwd, value => {
    if (typeof value !== 'string' || !value.trim()) throw new Error('verifyCwd must be a non-empty string');
    return value.trim();
  });
  const maxVerifyAttempts = optional(body.maxVerifyAttempts, value =>
    requireBoundedInt(value, 'maxVerifyAttempts', MAX_ALLOWED_VERIFY_ATTEMPTS),
  );
  const targetBranch = optional(body.targetBranch, value => {
    if (typeof value !== 'string' || !isAgentBranch(value) || !BRANCH_RE.test(value)) {
      throw new Error('targetBranch must be a code-agent/* branch');
    }
    if (role !== 'coder') throw new Error('targetBranch is only valid for coder runs');
    return value;
  });
  if (targetBranch && isAgentBranch(String(body.baseBranch ?? ''))) {
    throw new Error('baseBranch must not be a code-agent/* branch when targetBranch is set');
  }
  const maxRevisions = optional(body.maxRevisions, value =>
    requireBoundedInt(value, 'maxRevisions', MAX_ALLOWED_REVISIONS),
  );
  const approvers = optional(body.approvers, value => {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_APPROVERS) {
      throw new Error(`approvers must be a non-empty array of at most ${MAX_APPROVERS} group: or user: refs`);
    }
    return value.map((entry, index) => {
      if (typeof entry !== 'string') {
        throw new Error(`approvers[${index}] must be a string starting with group: or user:`);
      }
      const trimmed = entry.trim();
      if (!/^(group|user):.+$/.test(trimmed)) {
        throw new Error(`approvers[${index}] must start with group: or user: and have a non-empty name`);
      }
      return trimmed;
    });
  });
  const humanAnswerTimeoutHours = optional(body.humanAnswerTimeoutHours, value => {
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value <= 0 ||
      value >= MAX_HUMAN_ANSWER_TIMEOUT_HOURS
    ) {
      throw new Error(
        `humanAnswerTimeoutHours must be a number > 0 and < ${MAX_HUMAN_ANSWER_TIMEOUT_HOURS}`,
      );
    }
    return value;
  });
  const prTitle = optional(body.prTitle, value => requireText(value, 'prTitle'));
  const prTemplate = optional(body.prTemplate, value => {
    const text = requireText(value, 'prTemplate');
    if (Array.from(text).length > MAX_PR_TEMPLATE_CHARS) {
      throw new Error(`prTemplate must be at most ${MAX_PR_TEMPLATE_CHARS} characters`);
    }
    return text;
  });
  const prTemplatePath = optional(body.prTemplatePath, value => {
    const path = requireText(value, 'prTemplatePath');
    if (!isSafeTemplatePath(path)) {
      throw new Error('prTemplatePath must be a relative path inside the repository');
    }
    return path;
  });
  const spec = truncateHeadTail(body.spec as string, MAX_SPEC_CHARS);

  return {
    role,
    workspaceKey,
    repo: typeof body.repo === 'string' ? body.repo : '',
    baseBranch: typeof body.baseBranch === 'string' ? body.baseBranch : '',
    spec,
    ...(delegation && Object.keys(delegation).length > 0 ? { delegation } : {}),
    ...(workspace && Object.keys(workspace).length > 0 ? { workspace } : {}),
    ...(verifyCommands ? { verifyCommands } : {}),
    ...(verifyCwd ? { verifyCwd } : {}),
    ...(maxVerifyAttempts !== undefined ? { maxVerifyAttempts } : {}),
    ...(targetBranch ? { targetBranch } : {}),
    ...(maxRevisions !== undefined ? { maxRevisions } : {}),
    ...(approvers ? { approvers } : {}),
    ...(humanAnswerTimeoutHours !== undefined ? { humanAnswerTimeoutHours } : {}),
    ...(prTitle ? { prTitle } : {}),
    ...(prTemplate ? { prTemplate } : {}),
    ...(prTemplatePath ? { prTemplatePath } : {}),
  };
}
