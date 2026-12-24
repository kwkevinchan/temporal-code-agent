const GENERIC_WRAPPER_RE = /^(?:Activity task failed|Child Workflow execution failed)$/i;

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Extracts the deepest meaningful cause message from a Temporal failure chain
 * (such as `ActivityFailure` whose outer message is only "Activity task failed").
 */
export function causeMessageOf(error: unknown): string {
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
  return message;
}
