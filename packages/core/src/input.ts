import {
  BRANCH_RE,
  isAgentBranch,
  MAX_APPROVERS,
  MAX_HUMAN_ANSWER_TIMEOUT_HOURS,
  MAX_SPEC_CHARS,
} from './config';
import { truncateHeadTail } from './truncate';

export type Envelope = {
  /** Written by the chat service, never by the model. */
  aiChat?: { requestedBy: string; approvedBy: string };
  /** Short-lived HMAC grant written by the chat service; verified by orchestrator.verifyGrant. */
  aiChatGrant?: string;
  /**
   * Encrypted user-authorization ticket (JWE ciphertext). Same trust rule as
   * `aiChat` and `aiChatGrant`: only the last trusted argument counts.
   * Stripped from the body so it never becomes part of the agent spec.
   */
  aiChatTicket?: string;
};

export type CodeAgentInput = Envelope & {
  subagentType: 'researcher' | 'coder';
  workspaceKey: string;
  repo: string;
  baseBranch: string;
  spec: string;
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

const FIELDS = ['subagentType', 'workspaceKey', 'repo', 'baseBranch', 'spec'] as const;
const MAX_ALLOWED_VERIFY_ATTEMPTS = 10;
const MAX_ALLOWED_REVISIONS = 10;

function optional<T>(value: unknown, parse: (value: unknown) => T): T | undefined {
  if (value === undefined) return undefined;
  return parse(value);
}

/**
 * Turns the workflow arguments into one input.
 *
 * Models often send `args` as a JSON string. The chat service then appends its
 * envelope, grant, and ticket as one more argument, and it cannot clean fields
 * inside the string. So with more than one argument only the last one is trusted
 * for them. A lone JSON string is untrusted.
 */
export function readInput(args: unknown[]): CodeAgentInput {
  const first = typeof args[0] === 'string' ? JSON.parse(args[0]) : args[0];
  if (typeof first !== 'object' || first === null) {
    throw new Error('The first argument must be an object or a JSON object string.');
  }
  const body = { ...(first as Record<string, unknown>) };
  // One real object: ai-chat has already replaced these inside it.
  const alone = args.length === 1 && typeof args[0] !== 'string';
  const trusted = (alone ? body : args.length > 1 ? args[args.length - 1] : {}) as Envelope;
  const { aiChat, aiChatGrant } = trusted;
  const aiChatTicket =
    typeof trusted.aiChatTicket === 'string' && trusted.aiChatTicket.trim() ? trusted.aiChatTicket.trim() : undefined;
  delete body.aiChat;
  delete body.aiChatGrant;
  delete body.aiChatTicket;
  const missing = FIELDS.filter(key => typeof body[key] !== 'string' || !body[key]);
  if (missing.length > 0) throw new Error(`Missing input: ${missing.join(', ')}`);
  const subagentType =
    body.subagentType === 'researcher' || body.subagentType === 'coder' ? body.subagentType : undefined;
  if (subagentType === undefined) throw new Error('subagentType must be "researcher" or "coder"');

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
    if (subagentType !== 'coder') throw new Error('targetBranch is only valid for coder runs');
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
    ...(body as unknown as CodeAgentInput),
    subagentType,
    spec,
    aiChat,
    aiChatGrant,
    ...(aiChatTicket ? { aiChatTicket } : {}),
    ...(verifyCommands ? { verifyCommands } : {}),
    ...(verifyCwd ? { verifyCwd } : {}),
    ...(maxVerifyAttempts !== undefined ? { maxVerifyAttempts } : {}),
    ...(targetBranch ? { targetBranch } : {}),
    ...(maxRevisions !== undefined ? { maxRevisions } : {}),
    ...(approvers ? { approvers } : {}),
    ...(humanAnswerTimeoutHours !== undefined ? { humanAnswerTimeoutHours } : {}),
  };
}
