import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RunKeyRecord } from '../store/types';
import type { McpCallLogStore, McpCallOutcome } from '../store/types';
import { createAuthProvider, type McpRunAuthContext, type UpstreamAuthProvider } from './auth';
import type { McpGatewayConfig, McpUpstreamConfig } from './config';
import type { RunContextSource } from './runContext';
import { classifyTool, DEFAULT_MAX_MCP_REQUEST_BYTES, MCP_PROTOCOL_VERSION, prefixToolName, splitPrefixedToolName } from './limits';
import { redactForLog, redactText } from './redact';
import { McpUpstreamClient, UpstreamCallError } from './upstream';
import { renderToolContent, UNTRUSTED_NOTICE } from './wrap';

export type McpGatewayOptions = {
  config: McpGatewayConfig;
  /** Run-level context. Interim backing store; see {@link RunContextSource}. */
  runs: RunContextSource;
  calls: McpCallLogStore;
  env?: NodeJS.ProcessEnv;
  maxRequestBytes?: number;
  fetchImpl?: typeof fetch;
};

export type McpHandleAuth = {
  /** Live run for this bearer, or undefined when the key is missing, expired, or revoked. */
  authenticate(): Promise<RunKeyRecord | undefined>;
};

type RpcId = string | number | null;

const REQUEST_METHODS = new Set(['initialize', 'ping', 'tools/list', 'tools/call']);

/**
 * Stateless MCP Streamable HTTP endpoint. No Mcp-Session-Id is issued.
 * JSON responses only. The sandbox run key is checked here and never sent upstream.
 *
 * When the process has no upstream config, the proxy does not mount this handler
 * and POST /mcp returns 404.
 */
export class McpGateway {
  private readonly providers: Map<string, UpstreamAuthProvider>;
  private readonly maxRequestBytes: number;
  private readonly fetchImpl?: typeof fetch;

  constructor(private readonly options: McpGatewayOptions) {
    const env = options.env ?? process.env;
    this.providers = new Map(
      options.config.upstreams.map(upstream => [upstream.name, createAuthProvider(upstream.auth, env)]),
    );
    this.maxRequestBytes = options.maxRequestBytes ?? DEFAULT_MAX_MCP_REQUEST_BYTES;
    this.fetchImpl = options.fetchImpl;
  }

  async handle(req: IncomingMessage, res: ServerResponse, auth: McpHandleAuth): Promise<void> {
    try {
      await this.dispatch(req, res, auth);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'failed';
      console.error('mcp gateway error', redactText(message, this.everySecret()));
      if (!res.headersSent) writeJson(res, 500, rpcError(null, -32603, 'Internal error'));
      else res.end();
    }
  }

  private async dispatch(req: IncomingMessage, res: ServerResponse, auth: McpHandleAuth): Promise<void> {
    if (req.method !== 'POST') {
      writeJson(res, 405, rpcError(null, -32600, 'Method Not Allowed'), { allow: 'POST' });
      return;
    }
    const run = await auth.authenticate();
    if (!run) {
      const body = JSON.stringify({ error: { message: 'unknown or expired key' } });
      res.writeHead(401, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    const body = await readBody(req, this.maxRequestBytes);
    if (!body.ok) {
      writeJson(res, body.status, rpcError(null, -32600, body.message));
      if (body.overflow) req.destroy();
      return;
    }
    const parsed = parseRpc(body.text);
    if (!parsed.ok) {
      writeJson(res, parsed.status, parsed.error);
      return;
    }
    const request = parsed.request;
    if (request.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (request.id === undefined) {
      writeJson(res, 400, rpcError(null, -32600, 'Invalid Request'));
      return;
    }
    const id = request.id;
    if (!REQUEST_METHODS.has(request.method)) {
      writeJson(res, 200, rpcError(id, -32601, 'Method not found'));
      return;
    }
    if (request.method === 'initialize') {
      writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'code-agent-mcp', version: '0.0.1' },
          instructions: UNTRUSTED_NOTICE,
        },
      });
      return;
    }
    if (request.method === 'ping') {
      writeJson(res, 200, { jsonrpc: '2.0', id, result: {} });
      return;
    }
    const context = await this.runContext(run);
    if (request.method === 'tools/list') {
      if (hasCursor(request.params)) {
        writeJson(res, 200, { jsonrpc: '2.0', id, result: { tools: [] } });
        return;
      }
      const tools = await this.listTools(context);
      writeJson(res, 200, { jsonrpc: '2.0', id, result: { tools } });
      return;
    }
    const result = await this.callTool(run, context, request.params);
    writeJson(res, 200, { jsonrpc: '2.0', id, result });
  }

  private async runContext(run: RunKeyRecord): Promise<McpRunAuthContext & { allowed: Set<string> }> {
    const context = await this.options.runs.get(run.runId);
    return {
      runId: run.runId,
      initiator: context?.initiator ?? null,
      verified: context?.verified === true,
      trigger: context?.trigger ?? 'automatic',
      allowed: new Set(context?.upstreams ?? []),
    };
  }

  private async listTools(ctx: McpRunAuthContext & { allowed: Set<string> }) {
    const listed = await Promise.all(
      this.options.config.upstreams.map(async upstream => {
        if (!ctx.allowed.has(upstream.name)) return [];
        if (this.unavailable(upstream, ctx)) return [];
        try {
          const tools = await this.client(upstream, ctx).listTools();
          return tools.flatMap(tool => this.publishedTool(upstream, tool));
        } catch (error) {
          console.error(`mcp upstream ${upstream.name} tools/list skipped: ${this.safe(error, upstream)}`);
          return [];
        }
      }),
    );
    return listed.flat();
  }

  private publishedTool(upstream: McpUpstreamConfig, tool: { name: string; description?: string; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }) {
    if (!upstream.tools.includes(tool.name)) return [];
    if (classifyTool(tool.name, tool.annotations, upstream.writeTools) === 'blocked') return [];
    return [
      {
        name: prefixToolName(upstream.name, tool.name),
        ...(tool.description ? { description: tool.description } : {}),
        inputSchema: tool.inputSchema ?? { type: 'object' },
      },
    ];
  }

  private async callTool(run: RunKeyRecord, ctx: McpRunAuthContext & { allowed: Set<string> }, params: unknown) {
    const started = Date.now();
    const record = asRecord(params);
    const name = typeof record?.name === 'string' ? record.name : '';
    if (!name || (record?.arguments !== undefined && !isJsonObject(record.arguments))) {
      await this.options.calls.append({
        runId: run.runId,
        initiator: ctx.initiator,
        upstream: null,
        tool: name || '(missing)',
        params: redactForLog(record?.arguments ?? {}, [run.key]),
        resultCount: 0,
        bytes: 0,
        durationMs: elapsed(started),
        outcome: 'denied',
      });
      return toolError(name ? 'Tool arguments must be an object.' : 'Tool name is required.');
    }
    const args = record?.arguments ?? {};
    const split = splitPrefixedToolName(name);
    const upstream = split ? this.options.config.upstreams.find(item => item.name === split.upstream) : undefined;
    const secrets = this.secretsFor(run.key, upstream);
    const loggedParams = redactForLog(args, secrets);
    const base = {
      runId: run.runId,
      initiator: ctx.initiator,
      upstream: split?.upstream ?? null,
      tool: split?.tool ?? name,
      params: loggedParams,
    };
    const deny = async (message: string) => {
      await this.options.calls.append({
        ...base,
        resultCount: 0,
        bytes: 0,
        durationMs: elapsed(started),
        outcome: 'denied',
      });
      return toolError(message);
    };
    if (upstream && ctx.trigger === 'automatic' && this.providers.get(upstream.name)?.needsUser) {
      return deny(this.unavailable(upstream, ctx)!);
    }
    if (!split || !upstream || !ctx.allowed.has(split.upstream)) {
      return deny(`Tool "${name}" is not available for this run.`);
    }
    const unavailable = this.unavailable(upstream, ctx);
    if (unavailable) return deny(unavailable);
    const allowlisted = upstream.tools.includes(split.tool);
    const listedWrite = upstream.writeTools.includes(split.tool);
    if (!allowlisted && !listedWrite) return deny(`Tool "${name}" is not available for this run.`);
    if (listedWrite) return this.blocked(base, name, started);

    const reserved = await this.options.calls.reserveOrReject({
      ...base,
      maxCalls: upstream.limits.maxCallsPerRun,
      maxBytes: upstream.limits.maxRunBytes,
      runMaxCalls: this.options.config.limits.maxCallsPerRun,
      runMaxBytes: this.options.config.limits.maxRunBytes,
    });
    if (!reserved.ok) {
      const message =
        reserved.reason === 'calls'
          ? `Call limit of ${reserved.scope === 'run' ? this.options.config.limits.maxCallsPerRun : upstream.limits.maxCallsPerRun} per run reached.`
          : `Byte limit of ${reserved.scope === 'run' ? this.options.config.limits.maxRunBytes : upstream.limits.maxRunBytes} per run reached.`;
      return toolError(message);
    }

    const client = this.client(upstream, ctx);
    try {
      const tools = await client.listTools();
      const meta = tools.find(tool => tool.name === split.tool);
      if (!meta) {
        await this.finish(reserved.id, 'error', 0, 0, started);
        return toolError(`Tool "${name}" is not provided by the upstream.`);
      }
      if (classifyTool(meta.name, meta.annotations, upstream.writeTools) === 'blocked') {
        await this.finish(reserved.id, 'blocked', 0, 0, started);
        return toolError(`Tool "${name}" requires human approval, not available yet.`);
      }
      const result = await client.callTool(split.tool, args);
      const rendered = renderToolContent(prefixToolName(upstream.name, split.tool), result.content, text =>
        redactText(text, secrets),
      );
      const outcome: McpCallOutcome = result.isError ? 'error' : 'success';
      await this.finish(reserved.id, outcome, result.bytes, rendered.resultCount, started);
      return { content: [{ type: 'text', text: rendered.text }], isError: result.isError };
    } catch (error) {
      const failure = this.failureOf(error);
      await this.finish(reserved.id, failure.outcome, failure.bytes, 0, started);
      console.error(`mcp upstream ${upstream.name} tools/call ${failure.outcome}: ${this.safe(error, upstream, secrets)}`);
      return toolError(failure.message(upstream));
    }
  }

  /**
   * Why this upstream cannot serve this run, or undefined when it can. Auth that acts as the
   * initiator needs a user identity, which automatic runs do not have.
   */
  private unavailable(upstream: McpUpstreamConfig, ctx: McpRunAuthContext): string | undefined {
    const provider = this.providers.get(upstream.name);
    if (!provider?.needsUser) return undefined;
    if (ctx.trigger === 'automatic' || !ctx.initiator) {
      return `This run was triggered automatically and has no user identity, so upstream "${upstream.name}" cannot be used.`;
    }
    if (provider.headers(ctx) === undefined) {
      return `Upstream "${upstream.name}" uses auth type ${provider.type}, which is not supported yet.`;
    }
    return undefined;
  }

  private async blocked(
    base: { runId: string; initiator: string | null; upstream: string | null; tool: string; params: unknown },
    name: string,
    started: number,
  ) {
    await this.options.calls.append({
      ...base,
      resultCount: 0,
      bytes: 0,
      durationMs: elapsed(started),
      outcome: 'blocked',
    });
    return toolError(`Tool "${name}" requires human approval, not available yet.`);
  }

  private failureOf(error: unknown): {
    outcome: 'timeout' | 'over_limit' | 'error';
    bytes: number;
    message: (upstream: McpUpstreamConfig) => string;
  } {
    if (error instanceof UpstreamCallError && error.kind === 'timeout') {
      return {
        outcome: 'timeout',
        bytes: 0,
        message: upstream => `Upstream call timed out after ${upstream.limits.timeoutMs} ms.`,
      };
    }
    if (error instanceof UpstreamCallError && error.kind === 'too_large' && error.method === 'tools/call') {
      return {
        outcome: 'over_limit',
        bytes: error.bytes,
        message: upstream => `Upstream response exceeded the ${upstream.limits.maxResponseBytes} byte limit.`,
      };
    }
    return { outcome: 'error', bytes: 0, message: () => 'Upstream call failed.' };
  }

  private async finish(
    id: string,
    outcome: Exclude<McpCallOutcome, 'pending'>,
    bytes: number,
    resultCount: number,
    started: number,
  ) {
    await this.options.calls.finalize(id, {
      outcome,
      bytes,
      resultCount,
      durationMs: elapsed(started),
    });
  }

  private client(upstream: McpUpstreamConfig, ctx: McpRunAuthContext): McpUpstreamClient {
    const provider = this.providers.get(upstream.name);
    if (!provider) throw new Error(`no auth provider for upstream ${upstream.name}`);
    return new McpUpstreamClient({
      url: upstream.url,
      headers: provider.headers(ctx) ?? {},
      timeoutMs: upstream.limits.timeoutMs,
      maxResponseBytes: upstream.limits.maxResponseBytes,
      fetchImpl: this.fetchImpl,
    });
  }

  private secretsFor(runKey: string, upstream?: McpUpstreamConfig): string[] {
    const secrets = [runKey];
    if (upstream) secrets.push(...(this.providers.get(upstream.name)?.secrets() ?? []));
    return secrets;
  }

  private everySecret(): string[] {
    const secrets: string[] = [];
    for (const provider of this.providers.values()) secrets.push(...provider.secrets());
    return secrets;
  }

  private safe(error: unknown, upstream: McpUpstreamConfig, extra: readonly string[] = []): string {
    const message = error instanceof Error ? error.message : 'upstream failed';
    return redactText(message, [...(this.providers.get(upstream.name)?.secrets() ?? []), ...extra]);
  }
}

function elapsed(started: number): number {
  return Math.max(0, Date.now() - started);
}

function toolError(text: string) {
  return { content: [{ type: 'text', text }], isError: true };
}

function hasCursor(params: unknown): boolean {
  const cursor = asRecord(params)?.cursor;
  return typeof cursor === 'string' && cursor.length > 0;
}

function isJsonObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isJsonObject(value) ? (value as Record<string, unknown>) : undefined;
}

type RpcRequest = { method: string; id?: RpcId; params?: unknown };

function parseRpc(
  text: string,
): { ok: true; request: RpcRequest } | { ok: false; status: number; error: ReturnType<typeof rpcError> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text || '');
  } catch {
    return { ok: false, status: 400, error: rpcError(null, -32700, 'Parse error') };
  }
  if (Array.isArray(parsed)) {
    return { ok: false, status: 400, error: rpcError(null, -32600, 'Batch requests are not supported') };
  }
  const record = asRecord(parsed);
  if (!record || record.jsonrpc !== '2.0' || typeof record.method !== 'string' || !record.method) {
    return { ok: false, status: 400, error: rpcError(normalizeId(record?.id) ?? null, -32600, 'Invalid Request') };
  }
  if (record.id !== undefined && normalizeId(record.id) === undefined) {
    return { ok: false, status: 400, error: rpcError(null, -32600, 'Invalid Request') };
  }
  return {
    ok: true,
    request: {
      method: record.method,
      ...(record.id === undefined ? {} : { id: record.id as RpcId }),
      params: record.params,
    },
  };
}

function normalizeId(value: unknown): RpcId | undefined {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'number') return value;
  return undefined;
}

function rpcError(id: RpcId, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function writeJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    ...extra,
  });
  res.end(payload);
}

async function readBody(
  req: IncomingMessage,
  limit: number,
): Promise<{ ok: true; text: string } | { ok: false; status: number; message: string; overflow: boolean }> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    return { ok: false, status: 413, message: `request body exceeds ${limit} bytes`, overflow: true };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const part of req) {
    const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
    total += buf.length;
    if (total > limit) {
      return { ok: false, status: 413, message: `request body exceeds ${limit} bytes`, overflow: true };
    }
    chunks.push(buf);
  }
  return { ok: true, text: Buffer.concat(chunks, total).toString('utf8') };
}
