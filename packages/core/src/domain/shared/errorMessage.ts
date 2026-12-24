const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/\b(token|api[_-]?key|password|secret)\s*([=:])\s*([^\s,;'"`]+)/gi, '$1$2[REDACTED]'],
];

const GENERIC_WRAPPER_RE = /^(?:Activity task failed|Child Workflow execution failed)$/i;

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Extracts the deepest meaningful cause message from a Temporal failure chain
 * (such as `ActivityFailure` whose outer message is only "Activity task failed"),
 * redacts obvious credentials, and caps length for safe reporting.
 */
export function rootCauseMessageOf(error: unknown, maxLength = 500): string {
  let message = messageOf(error).trim();
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth++) {
    const next = (current as { cause?: unknown }).cause;
    if (!next || typeof next !== 'object') break;
    const nextMessage = typeof (next as { message?: unknown }).message === 'string'
      ? (next as { message: string }).message.trim()
      : '';
    if (nextMessage) {
      if (!message || GENERIC_WRAPPER_RE.test(message) || !GENERIC_WRAPPER_RE.test(nextMessage)) {
        message = nextMessage;
      }
    }
    current = next;
  }
  let sanitized = message;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  if (sanitized.length > maxLength) {
    return `${sanitized.slice(0, Math.max(0, maxLength - 3))}...`;
  }
  return sanitized;
}
