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
  signal?: AbortSignal;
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
      const listed = body?.tools;
      if (Array.isArray(listed)) {
        for (const entry of listed) {
          const tool = parseTool(entry);
          if (tool) tools.push(tool);
        }
      }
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
    await this.notify('notifications/initialized');
    this.opened = true;
  }

  private async notify(method: string): Promise<void> {
    await this.post(method, undefined, true);
  }

  private async request(method: string, params: unknown): Promise<RpcResult> {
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

    const signal = this.timeoutSignal();
    let response: Response;
    try {
      response = await this.fetchImpl(this.options.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal,
        redirect: 'error',
      });
    } catch (error) {
      if (isTimeout(error, signal)) throw new UpstreamCallError('timeout', method, 'upstream timed out');
      throw new UpstreamCallError('protocol', method, 'upstream request failed');
    }

    const session = response.headers.get('mcp-session-id');
    if (session?.trim()) this.sessionId = session.trim();

    let read: { text: string; bytes: number; overflow: boolean };
    try {
      // maxResponseBytes limits tool results. initialize and tools/list (schemas) get a larger fixed cap.
      const cap = method === 'tools/call' ? this.options.maxResponseBytes : Math.max(this.options.maxResponseBytes, MAX_UPSTREAM_CONTROL_BYTES);
      read = await readCapped(response, cap, signal);
    } catch (error) {
      if (error instanceof UpstreamCallError) throw error;
      if (isTimeout(error, signal)) throw new UpstreamCallError('timeout', method, 'upstream timed out');
      throw new UpstreamCallError('protocol', method, 'upstream request failed');
    }
    if (read.overflow) {
      throw new UpstreamCallError('too_large', method, 'upstream response exceeds the byte limit', read.bytes);
    }
    if (notification) {
      if (response.status !== 200 && response.status !== 202 && response.status !== 204) {
        throw new UpstreamCallError('http', method, `upstream HTTP ${response.status}`, read.bytes);
      }
      return { result: undefined, bytes: read.bytes };
    }
    if (!response.ok) {
      throw new UpstreamCallError('http', method, `upstream HTTP ${response.status}`, read.bytes);
    }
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

  /** One deadline for the whole operation (initialize, tools/list and tools/call together). */
  private timeoutSignal(): AbortSignal {
    if (this.deadline) return this.deadline;
    this.deadline = this.composeDeadline();
    return this.deadline;
  }

  private deadline?: AbortSignal;

  private composeDeadline(): AbortSignal {
    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const parent = this.options.signal;
    if (!parent) return timeout;
    return AbortSignal.any([timeout, parent]);
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  return undefined;
}

function parseTool(value: unknown): UpstreamTool | undefined {
  const record = asRecord(value);
  if (!record || typeof record.name !== 'string' || !record.name.trim()) return undefined;
  const annotations = asRecord(record.annotations);
  const tool: UpstreamTool = { name: record.name };
  if (typeof record.description === 'string') tool.description = record.description;
  if (record.inputSchema !== undefined) tool.inputSchema = record.inputSchema;
  if (annotations) {
    const parsed: ToolAnnotations = {};
    if (typeof annotations.readOnlyHint === 'boolean') parsed.readOnlyHint = annotations.readOnlyHint;
    if (typeof annotations.destructiveHint === 'boolean') parsed.destructiveHint = annotations.destructiveHint;
    if (Object.keys(parsed).length > 0) tool.annotations = parsed;
  }
  return tool;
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

async function readCapped(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ text: string; bytes: number; overflow: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) return { text: '', bytes: maxBytes + 1, overflow: true };
    return { text: buf.toString('utf8'), bytes: buf.length, overflow: false };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const cap = maxBytes + 1;
  while (total <= maxBytes) {
    if (signal.aborted) {
      await reader.cancel().catch(() => undefined);
      throw new UpstreamCallError('timeout', 'read', 'upstream timed out', total);
    }
    let next: ReadableStreamReadResult<Uint8Array>;
    try {
      next = await reader.read();
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      if (isTimeout(error, signal)) throw new UpstreamCallError('timeout', 'read', 'upstream timed out', total);
      throw error;
    }
    if (next.done) break;
    const buf = Buffer.from(next.value);
    const room = cap - total;
    if (buf.length > room) {
      chunks.push(buf.subarray(0, room));
      total += room;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(buf);
    total += buf.length;
  }
  const overflow = total > maxBytes;
  return {
    text: overflow ? '' : Buffer.concat(chunks).toString('utf8'),
    bytes: total,
    overflow,
  };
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
