import { isRecord } from '../../domain/shared/record';
import { MCP_PROTOCOL_VERSION, type ToolAnnotations } from './limits';

export type UpstreamTool = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: ToolAnnotations;
};

export type UpstreamToolResult = {
  content: unknown;
  isError: boolean;
  /** HTTP body bytes of the tools/call response (maxResponseBytes + 1 when over the cap). */
  bytes: number;
};

/** Byte cap for upstream initialize and tools/list responses, which carry tool schemas. */
export const MAX_UPSTREAM_CONTROL_BYTES = 1024 * 1024;

export class UpstreamCallError extends Error {
  constructor(
    readonly kind: 'timeout' | 'http' | 'protocol' | 'too_large',
    readonly method: string,
    message: string,
    readonly bytes = 0,
  ) {
    super(message);
    this.name = 'UpstreamCallError';
  }
}

export type UpstreamClientOptions = {
  url: string;
  /** Auth headers only. The sandbox Authorization header is never copied in. */
  headers: Record<string, string>;
  timeoutMs: number;
  maxResponseBytes: number;
  fetchImpl?: typeof fetch;
};

type RpcResult = { result: unknown; bytes: number };

/**
 * Streamable HTTP client for one gateway operation.
 * Sends initialize and notifications/initialized, then the real method.
 * Carries Mcp-Session-Id and MCP-Protocol-Version back to that upstream only.
 * Each instance is one operation so nothing is shared across replicas.
 */
export class McpUpstreamClient {
  private sessionId?: string;
  private protocolVersion = MCP_PROTOCOL_VERSION;
  private nextId = 1;
  private opened = false;
  /** One deadline for the whole operation (initialize, tools/list and tools/call together). */
  private deadline?: AbortSignal;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: UpstreamClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async listTools(): Promise<UpstreamTool[]> {
    await this.ready();
    const tools: UpstreamTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const { result } = await this.request('tools/list', cursor ? { cursor } : {});
      const body = asRecord(result);
      const listed = Array.isArray(body?.tools) ? body.tools : [];
      tools.push(...listed.flatMap(entry => parseTool(entry) ?? []));
      const next = body?.nextCursor;
      if (typeof next !== 'string' || next.length === 0) break;
      cursor = next;
    }
    return tools;
  }

  async callTool(name: string, args: unknown): Promise<UpstreamToolResult> {
    await this.ready();
    const { result, bytes } = await this.request('tools/call', { name, arguments: args ?? {} });
    const body = asRecord(result);
    return {
      content: body?.content,
      isError: body?.isError === true,
      bytes,
    };
  }

  private async ready(): Promise<void> {
    if (this.opened) return;
    const { result } = await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'temporal-code-agent', version: '0.0.1' },
    });
    const version = asRecord(result)?.protocolVersion;
    if (typeof version === 'string' && version.trim()) this.protocolVersion = version.trim();
    await this.post('notifications/initialized', undefined, true);
    this.opened = true;
  }

  private request(method: string, params: unknown): Promise<RpcResult> {
    return this.post(method, params, false);
  }

  private async post(method: string, params: unknown, notification: boolean): Promise<RpcResult> {
    const id = this.nextId++;
    const payload = notification
      ? { jsonrpc: '2.0', method }
      : { jsonrpc: '2.0', id, method, params };
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.options.headers,
    };
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
    if (method !== 'initialize') headers['mcp-protocol-version'] = this.protocolVersion;

    const signal = (this.deadline ??= AbortSignal.timeout(this.options.timeoutMs));
    // maxResponseBytes limits tool results. initialize and tools/list (schemas) get a larger fixed cap.
    const { maxResponseBytes } = this.options;
    const cap = method === 'tools/call' ? maxResponseBytes : Math.max(maxResponseBytes, MAX_UPSTREAM_CONTROL_BYTES);
    let response: Response;
    let read: CappedBody;
    try {
      response = await this.fetchImpl(this.options.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal,
        redirect: 'error',
      });
      this.sessionId = response.headers.get('mcp-session-id')?.trim() || this.sessionId;
      read = await readCapped(response, cap, signal);
    } catch (error) {
      if (isTimeout(error, signal)) throw new UpstreamCallError('timeout', method, 'upstream timed out');
      throw new UpstreamCallError('protocol', method, 'upstream request failed');
    }
    if (read.overflow) {
      throw new UpstreamCallError('too_large', method, 'upstream response exceeds the byte limit', read.bytes);
    }
    const accepted = notification ? [200, 202, 204].includes(response.status) : response.ok;
    if (!accepted) throw new UpstreamCallError('http', method, `upstream HTTP ${response.status}`, read.bytes);
    if (notification) return { result: undefined, bytes: read.bytes };
    let messages: unknown[];
    try {
      messages = parseMessages(response.headers.get('content-type') ?? '', read.text);
    } catch {
      throw new UpstreamCallError('protocol', method, 'upstream response was not JSON-RPC', read.bytes);
    }
    const match = messages.find(message => asRecord(message)?.id === id);
    const record = asRecord(match);
    if (!record) throw new UpstreamCallError('protocol', method, 'upstream response missing json-rpc id', read.bytes);
    if (record.error !== undefined) {
      const message = asRecord(record.error)?.message;
      throw new UpstreamCallError(
        'protocol',
        method,
        typeof message === 'string' && message.trim() ? message.trim() : 'upstream json-rpc error',
        read.bytes,
      );
    }
    return { result: record.result, bytes: read.bytes };
  }

}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function parseTool(value: unknown): UpstreamTool | undefined {
  const record = asRecord(value);
  if (typeof record?.name !== 'string' || !record.name.trim()) return undefined;
  const { name, description, inputSchema } = record;
  const { readOnlyHint, destructiveHint } = asRecord(record.annotations) ?? {};
  const annotations: ToolAnnotations = {
    ...(typeof readOnlyHint === 'boolean' ? { readOnlyHint } : {}),
    ...(typeof destructiveHint === 'boolean' ? { destructiveHint } : {}),
  };
  return {
    name,
    ...(typeof description === 'string' ? { description } : {}),
    ...(inputSchema !== undefined ? { inputSchema } : {}),
    ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
  };
}

function parseMessages(contentType: string, body: string): unknown[] {
  if (!body.trim()) return [];
  if (contentType.includes('text/event-stream')) {
    const messages: unknown[] = [];
    for (const block of body.split(/\n\n/)) {
      const data = block
        .split('\n')
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart())
        .join('\n');
      if (!data || data === '[DONE]') continue;
      messages.push(JSON.parse(data));
    }
    return messages;
  }
  const parsed = JSON.parse(body);
  return Array.isArray(parsed) ? parsed : [parsed];
}

type CappedBody = { text: string; bytes: number; overflow: boolean };

/** Stops reading one byte past `maxBytes`. An over-limit body is reported without its text. */
async function readCapped(response: Response, maxBytes: number, signal: AbortSignal): Promise<CappedBody> {
  const reader = response.body?.getReader();
  if (!reader) return readUnstreamed(response, maxBytes, signal);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total <= maxBytes) {
      signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) return { text: Buffer.concat(chunks).toString('utf8'), bytes: total, overflow: false };
      chunks.push(next.value);
      total += next.value.length;
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  await reader.cancel().catch(() => undefined);
  return { text: '', bytes: maxBytes + 1, overflow: true };
}

/** For an empty response, or one from a custom `fetchImpl` that has no stream. */
async function readUnstreamed(response: Response, maxBytes: number, signal: AbortSignal): Promise<CappedBody> {
  signal.throwIfAborted();
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > maxBytes) return { text: '', bytes: maxBytes + 1, overflow: true };
  return { text: body.toString('utf8'), bytes: body.length, overflow: false };
}

function isTimeout(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    const name = (current as { name?: string }).name;
    if (name === 'TimeoutError' || name === 'AbortError') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
