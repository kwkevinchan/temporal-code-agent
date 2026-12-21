import { truncateHeadTail } from '@temporal-code-agent/core/truncate';

export const TOKEN_LIMIT_REACHED_CODE = 'token_limit_reached';

export type OpenCodeError = {
  name?: string;
  message: string;
  statusCode?: number;
  code?: string;
};

function parseResponseBody(raw: unknown): { code?: string; message?: string } {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return {
      code: typeof parsed?.error?.code === 'string' ? parsed.error.code : undefined,
      message: typeof parsed?.error?.message === 'string' ? parsed.error.message : undefined,
    };
  } catch {
    return {};
  }
}

function extractError(event: any): OpenCodeError | undefined {
  if (event?.type !== 'error') return undefined;
  const err = event.error;
  const data = err?.data;
  const body = parseResponseBody(data?.responseBody);
  const name = typeof err?.name === 'string' ? err.name : undefined;
  const statusCode = typeof data?.statusCode === 'number' ? data.statusCode : undefined;
  const code =
    body.code ??
    (typeof data?.code === 'string' ? data.code : undefined) ??
    (typeof err?.code === 'string' ? err.code : undefined);
  const message =
    (typeof data?.message === 'string' && data.message.trim()) ||
    (body.message && body.message.trim()) ||
    (typeof err?.message === 'string' && err.message.trim()) ||
    (typeof event.message === 'string' && event.message.trim()) ||
    JSON.stringify(err ?? event);
  return {
    ...(name !== undefined ? { name } : {}),
    message,
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(code !== undefined ? { code } : {}),
  };
}

function readOpenCode(output: string, maxBash: number): { answer: string[]; bash: string[]; errors: OpenCodeError[] } {
  let answer: string[] = [];
  const bash: string[] = [];
  const errors: OpenCodeError[] = [];
  for (const line of output.split('\n')) {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      continue; // not an event
    }
    const part = event?.part;
    if (event?.type === 'tool_use') {
      answer = [];
      if (part?.tool !== 'bash' || bash.length >= maxBash) continue;
      const state = part.state ?? {};
      const exit = state.metadata?.exit ?? state.metadata?.exitCode ?? state.status ?? '?';
      const command = String(state.input?.command ?? '?').replace(/\s+/g, ' ').slice(0, 200);
      bash.push(`$ ${command} -> exit ${exit}`);
    } else if (event?.type === 'text' && typeof part?.text === 'string') {
      answer.push(part.text);
    } else {
      const error = extractError(event);
      if (error) errors.push(error);
    }
  }
  return { answer, bash, errors };
}

/** Formats a parsed OpenCode JSON `error` event into a concise single-line summary. */
export function formatOpenCodeError(error: OpenCodeError): string {
  const meta: string[] = [];
  if (error.statusCode !== undefined) meta.push(String(error.statusCode));
  if (error.code) meta.push(error.code);
  const label = error.name ?? 'Error';
  const suffix = meta.length > 0 ? ` (${meta.join(', ')})` : '';
  return `${label}${suffix}: ${error.message}`;
}

/** Extracts `type: "error"` JSON events emitted by `opencode run --format json`. */
export function openCodeErrors(output: string): OpenCodeError[] {
  return readOpenCode(output, 0).errors;
}

/**
 * `opencode run --format json` prints one JSON event per line. The answer is the
 * text the model wrote after its last tool call.
 */
export function parseOpenCode(output: string): string {
  const { answer, errors } = readOpenCode(output, 0);
  const text = answer.join('\n').trim();
  if (!text) {
    if (errors.length > 0) {
      const detail = truncateHeadTail(errors.map(formatOpenCodeError).join('; '), 1000);
      throw new Error(`The agent finished without an answer: ${detail}`);
    }
    throw new Error('The agent finished without an answer');
  }
  return text;
}

/** One line per shell command the agent ran: "$ command -> exit N", for the report. */
export function bashLog(output: string, max = 30): string[] {
  return readOpenCode(output, max).bash;
}

/**
 * Extracts the OpenCode session id from `opencode run --format json` events.
 * Returns the last non-empty session id seen in the stream, or `undefined` if absent.
 */
export function extractSessionId(output: string): string | undefined {
  let found: string | undefined;
  for (const line of output.split('\n')) {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const candidate =
      (typeof event?.sessionID === 'string' && event.sessionID.trim()) ||
      (typeof event?.sessionId === 'string' && event.sessionId.trim()) ||
      (typeof event?.part?.sessionID === 'string' && event.part.sessionID.trim()) ||
      (typeof event?.part?.sessionId === 'string' && event.part.sessionId.trim()) ||
      '';
    if (candidate) found = candidate;
  }
  return found;
}
