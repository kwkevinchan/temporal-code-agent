import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RunKeyRecord, RunKeyStore } from '../../domain/ledger/ports';
import { MAX_RUN_COUNT } from '../../domain/shared/constants';
import { readTokenDetail, type TokenDetail } from '../../domain/shared/tokenDetail';
import { sendWithLlmAuth, type LlmAuthProvider } from '../llm-client/llmAuth';
import { HttpError, readBodyWithLimit } from './router';

export const MAX_CHAT_REQUEST_BYTES = 8 * 1024 * 1024;
/** Requests of one run key that an orchestrator replica forwards at the same time. */
export const MAX_CONCURRENT_CHAT_REQUESTS = 4;

const inFlight = new Map<string, number>();

export type LlmUpstream = {
  baseUrl: string;
  model: string;
  auth: LlmAuthProvider;
  fetchImpl: typeof fetch;
};

function tokenLimitReached(maxTokens: number): HttpError {
  return new HttpError(403, `token limit of ${maxTokens} reached for this run`, 'token_limit_reached');
}

/** A token count from a client, or undefined when it is not a number of at least 1. */
function tokenCount(value: unknown): number | undefined {
  const count = Math.floor(Number(value));
  return Number.isFinite(count) && count >= 1 ? count : undefined;
}

/**
 * Books up to `wanted` output tokens before the request is forwarded, so that concurrent requests see
 * them. `addUsage` is atomic, also across replicas. Returns what was booked.
 */
async function reserveTokens(run: RunKeyRecord, runKeys: RunKeyStore, wanted: number): Promise<number> {
  const after = await runKeys.addUsage(run.runId, wanted);
  if (!after) return 0;
  const usedBefore = after.used - wanted;
  if (usedBefore >= run.maxTokens) {
    await runKeys.addUsage(run.runId, -wanted);
    throw tokenLimitReached(run.maxTokens);
  }
  const booked = Math.min(wanted, Math.max(256, run.maxTokens - usedBefore));
  if (booked < wanted) await runKeys.addUsage(run.runId, booked - wanted);
  return booked;
}

/** Forwards one chat completion for a live run and adds its token usage to the run. */
export async function forwardChatCompletion(
  req: IncomingMessage,
  res: ServerResponse,
  run: RunKeyRecord,
  runKeys: RunKeyStore,
  upstream: LlmUpstream,
): Promise<void> {
  if (run.used >= run.maxTokens) throw tokenLimitReached(run.maxTokens);
  const running = inFlight.get(run.key) ?? 0;
  if (running >= MAX_CONCURRENT_CHAT_REQUESTS) {
    throw new HttpError(429, 'too many concurrent requests for this run', 'too_many_requests', { 'retry-after': '1' });
  }
  inFlight.set(run.key, running + 1);
  try {
    await forward(req, res, run, runKeys, upstream);
  } finally {
    const left = (inFlight.get(run.key) ?? 1) - 1;
    if (left > 0) inFlight.set(run.key, left);
    else inFlight.delete(run.key);
  }
}

async function forward(
  req: IncomingMessage,
  res: ServerResponse,
  run: RunKeyRecord,
  runKeys: RunKeyStore,
  upstream: LlmUpstream,
): Promise<void> {
  const tooLarge = new HttpError(413, `request is larger than ${MAX_CHAT_REQUEST_BYTES} bytes`, 'request_too_large', {
    connection: 'close',
  });
  const raw = await readBodyWithLimit(req, MAX_CHAT_REQUEST_BYTES, tooLarge);
  const body = JSON.parse(raw.toString('utf8') || '{}');
  body.model = upstream.model;
  if (body.n !== undefined) body.n = 1;
  // Keep one answer from using the rest of the budget.
  const asked = tokenCount(body.max_completion_tokens) ?? tokenCount(body.max_tokens) ?? 8192;
  let allowed = Math.min(asked, Math.max(256, run.maxTokens - run.used));
  // A run without a limit has nothing to book.
  const reserved = run.maxTokens < MAX_RUN_COUNT ? await reserveTokens(run, runKeys, allowed) : 0;
  if (reserved > 0) allowed = reserved;
  body.max_tokens = allowed;
  if (body.max_completion_tokens !== undefined) body.max_completion_tokens = allowed;
  if (body.stream) body.stream_options = { ...body.stream_options, include_usage: true };

  let tail = '';
  try {
    const response = await sendWithLlmAuth(upstream.auth, token =>
      upstream.fetchImpl(`${upstream.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
    );

    res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
    const decoder = new TextDecoder();
    if (response.body) {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        res.write(chunk);
        tail = (tail + decoder.decode(chunk, { stream: true })).slice(-4000);
      }
    }
    res.end();
  } finally {
    const totalTokens = usageOf(tail);
    const detail = detailedUsageOf(tail);
    const difference = totalTokens - reserved;
    if (difference !== 0 || Object.keys(detail).length > 0) await runKeys.addUsage(run.runId, difference, detail);
    console.log(JSON.stringify({ msg: 'llm usage', runId: run.runId, model: upstream.model, totalTokens, ...detail }));
  }
}

/** total_tokens from the last JSON body or the last SSE chunk that has usage. */
export function usageOf(tail: string): number {
  const matches = [...tail.matchAll(/"total_tokens"\s*:\s*(\d+)/g)];
  return Number(matches.at(-1)?.[1] ?? 0);
}

/** The token counts beside the total, from the last `usage` object of the answer. */
export function detailedUsageOf(tail: string): TokenDetail {
  const start = [...tail.matchAll(/"usage"\s*:\s*\{/g)].at(-1)?.index;
  // Without the start of the object, the tail is all inside it.
  const usage = start === undefined ? tail : tail.slice(start);
  // The first name that the server reports counts.
  const count = (...names: string[]) => {
    for (const name of names) {
      const value = [...usage.matchAll(new RegExp(`"${name}"\\s*:\\s*(\\d+)`, 'g'))].at(-1)?.[1];
      if (value !== undefined) return Number(value);
    }
    return undefined;
  };
  return readTokenDetail({
    inputTokens: count('prompt_tokens', 'input_tokens'),
    outputTokens: count('completion_tokens', 'output_tokens'),
    // `cached_tokens` is inside `prompt_tokens_details` or `input_tokens_details`.
    cachedInputTokens: count('cached_tokens', 'cache_read_input_tokens', 'prompt_cache_hit_tokens'),
    cacheWriteTokens: count('cache_creation_input_tokens', 'cache_write_tokens'),
  });
}
