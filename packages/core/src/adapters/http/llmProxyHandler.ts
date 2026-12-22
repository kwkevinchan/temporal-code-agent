import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RunKeyRecord, RunKeyStore } from '../../domain/ledger/ports';
import { sendWithLlmAuth, type LlmAuthProvider } from '../llm-client/llmAuth';
import { HttpError } from './router';

export type LlmUpstream = {
  baseUrl: string;
  model: string;
  auth: LlmAuthProvider;
  fetchImpl: typeof fetch;
};

/** Forwards one chat completion for a live run and adds its token usage to the run. */
export async function forwardChatCompletion(
  req: IncomingMessage,
  res: ServerResponse,
  run: RunKeyRecord,
  runKeys: RunKeyStore,
  upstream: LlmUpstream,
): Promise<void> {
  if (run.used >= run.maxTokens) {
    throw new HttpError(403, `token limit of ${run.maxTokens} reached for this run`, 'token_limit_reached');
  }
  let raw = '';
  for await (const part of req) raw += part;
  const body = JSON.parse(raw || '{}');
  body.model = upstream.model;
  // Keep one answer from using the rest of the budget.
  body.max_tokens = Math.min(Number(body.max_tokens) || 8192, Math.max(256, run.maxTokens - run.used));
  if (body.stream) body.stream_options = { ...body.stream_options, include_usage: true };

  const response = await sendWithLlmAuth(upstream.auth, token =>
    upstream.fetchImpl(`${upstream.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }),
  );

  res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
  let tail = '';
  const decoder = new TextDecoder();
  if (response.body) {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      res.write(chunk);
      tail = (tail + decoder.decode(chunk, { stream: true })).slice(-4000);
    }
  }
  res.end();
  const tokens = usageOf(tail);
  if (tokens > 0) await runKeys.addUsage(run.runId, tokens);
}

/** total_tokens from the last JSON body or the last SSE chunk that has usage. */
export function usageOf(tail: string): number {
  const matches = [...tail.matchAll(/"total_tokens"\s*:\s*(\d+)/g)];
  return Number(matches.at(-1)?.[1] ?? 0);
}
