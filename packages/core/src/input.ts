export type Envelope = {
  /** Written by ai-chat, never by the model. */
  aiChat?: { requestedBy: string; approvedBy: string };
  /** Short-lived HMAC grant written by ai-chat; verified by orchestrator.verifyGrant. */
  aiChatGrant?: string;
};

export type CodeAgentInput = Envelope & {
  subagentType: 'researcher' | 'coder' | 'fixer';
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
};

const FIELDS = ['subagentType', 'workspaceKey', 'repo', 'baseBranch', 'spec'] as const;
const MAX_ALLOWED_VERIFY_ATTEMPTS = 10;

/**
 * Turns the workflow arguments into one input.
 *
 * Models often send `args` as a JSON string. ai-chat then appends its envelope
 * and grant as one more argument, and it cannot clean fields inside the string.
 * So with more than one argument only the last one is trusted for them.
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
  delete body.aiChat;
  delete body.aiChatGrant;
  const missing = FIELDS.filter(key => typeof body[key] !== 'string' || !body[key]);
  if (missing.length > 0) throw new Error(`Missing input: ${missing.join(', ')}`);

  let verifyCommands: string[] | undefined;
  if (body.verifyCommands !== undefined) {
    if (
      !Array.isArray(body.verifyCommands) ||
      body.verifyCommands.length === 0 ||
      !body.verifyCommands.every(c => typeof c === 'string' && c.trim().length > 0)
    ) {
      throw new Error('verifyCommands must be a non-empty array of non-empty strings');
    }
    verifyCommands = body.verifyCommands.map(c => c.trim());
  }

  let verifyCwd: string | undefined;
  if (body.verifyCwd !== undefined) {
    if (typeof body.verifyCwd !== 'string' || !body.verifyCwd.trim()) {
      throw new Error('verifyCwd must be a non-empty string');
    }
    verifyCwd = body.verifyCwd.trim();
  }

  let maxVerifyAttempts: number | undefined;
  if (body.maxVerifyAttempts !== undefined) {
    if (
      typeof body.maxVerifyAttempts !== 'number' ||
      !Number.isInteger(body.maxVerifyAttempts) ||
      body.maxVerifyAttempts < 1 ||
      body.maxVerifyAttempts > MAX_ALLOWED_VERIFY_ATTEMPTS
    ) {
      throw new Error(`maxVerifyAttempts must be an integer between 1 and ${MAX_ALLOWED_VERIFY_ATTEMPTS}`);
    }
    maxVerifyAttempts = body.maxVerifyAttempts;
  }

  return {
    ...(body as unknown as CodeAgentInput),
    aiChat,
    aiChatGrant,
    ...(verifyCommands ? { verifyCommands } : {}),
    ...(verifyCwd ? { verifyCwd } : {}),
    ...(maxVerifyAttempts !== undefined ? { maxVerifyAttempts } : {}),
  };
}
