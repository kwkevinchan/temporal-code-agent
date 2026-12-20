import {
  BRANCH_RE,
  isAgentBranch,
  MAX_APPROVERS,
  MAX_HUMAN_ANSWER_TIMEOUT_HOURS,
  MAX_SPEC_CHARS,
  type AgentRole,
} from './config';
import { truncateHeadTail } from './truncate';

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
  workspaceKey: string;
  repo: string;
  baseBranch: string;
  spec: string;
  /** Optional neutral delegation metadata, grant, and encrypted user ticket. */
  delegation?: DelegationEnvelope;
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
};

const FIELDS = ['role', 'workspaceKey', 'repo', 'baseBranch', 'spec'] as const;
const MAX_ALLOWED_VERIFY_ATTEMPTS = 10;
const MAX_ALLOWED_REVISIONS = 10;

function optional<T>(value: unknown, parse: (value: unknown) => T): T | undefined {
  if (value === undefined) return undefined;
  return parse(value);
}

function parseDelegation(value: unknown): DelegationEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('delegation must be an object');
  }
  const rec = value as Record<string, unknown>;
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

/**
 * Validates and normalizes the structured workflow input object (`args[0]`).
 */
export function readInput(args: unknown[]): CodeAgentInput {
  const first = args[0];
  if (typeof first !== 'object' || first === null || Array.isArray(first)) {
    throw new Error('The workflow input must be a JSON object.');
  }
  const body = first as Record<string, unknown>;
  const missing = FIELDS.filter(key => typeof body[key] !== 'string' || !body[key]);
  if (missing.length > 0) throw new Error(`Missing input: ${missing.join(', ')}`);
  const role: AgentRole | undefined =
    body.role === 'researcher' || body.role === 'coder' ? body.role : undefined;
  if (role === undefined) throw new Error('role must be "researcher" or "coder"');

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
  const maxVerifyAttempts = optional(body.maxVerifyAttempts, value => {
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > MAX_ALLOWED_VERIFY_ATTEMPTS
    ) {
      throw new Error(`maxVerifyAttempts must be an integer between 1 and ${MAX_ALLOWED_VERIFY_ATTEMPTS}`);
    }
    return value;
  });
  const targetBranch = optional(body.targetBranch, value => {
    if (typeof value !== 'string' || !isAgentBranch(value) || !BRANCH_RE.test(value)) {
      throw new Error('targetBranch must be a code-agent/* branch');
    }
    if (role !== 'coder') throw new Error('targetBranch is only valid for coder runs');
    return value;
  });
  if (targetBranch && isAgentBranch(String(body.baseBranch))) {
    throw new Error('baseBranch must not be a code-agent/* branch when targetBranch is set');
  }
  const maxRevisions = optional(body.maxRevisions, value => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_ALLOWED_REVISIONS) {
      throw new Error(`maxRevisions must be an integer between 1 and ${MAX_ALLOWED_REVISIONS}`);
    }
    return value;
  });
  const approvers = optional(body.approvers, value => {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_APPROVERS) {
      throw new Error(`approvers must be a non-empty array of at most ${MAX_APPROVERS} group: or user: refs`);
    }
    const refs = value.map((entry, index) => {
      if (typeof entry !== 'string') {
        throw new Error(`approvers[${index}] must be a string starting with group: or user:`);
      }
      const trimmed = entry.trim();
      if (!/^(group|user):.+$/.test(trimmed)) {
        throw new Error(`approvers[${index}] must start with group: or user: and have a non-empty name`);
      }
      return trimmed;
    });
    return refs;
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
  const spec = truncateHeadTail(body.spec as string, MAX_SPEC_CHARS);

  return {
    role,
    workspaceKey: body.workspaceKey as string,
    repo: body.repo as string,
    baseBranch: body.baseBranch as string,
    spec,
    ...(delegation && Object.keys(delegation).length > 0 ? { delegation } : {}),
    ...(verifyCommands ? { verifyCommands } : {}),
    ...(verifyCwd ? { verifyCwd } : {}),
    ...(maxVerifyAttempts !== undefined ? { maxVerifyAttempts } : {}),
    ...(targetBranch ? { targetBranch } : {}),
    ...(maxRevisions !== undefined ? { maxRevisions } : {}),
    ...(approvers ? { approvers } : {}),
    ...(humanAnswerTimeoutHours !== undefined ? { humanAnswerTimeoutHours } : {}),
  };
}
