import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { McpCallLogStore, McpCallOutcome, RepoGrantStore, RunKeyRecord, RunStore } from '../../domain/ledger/ports';
import { createAuthProvider, type AuthHeadersResult, type McpRunAuthContext, type UpstreamAuthProvider } from './auth';
import type { McpGatewayConfig, McpUpstreamConfig } from './config';
import type { RunContextSource } from './runContext';
import { classifyTool, DEFAULT_MAX_MCP_REQUEST_BYTES, isWriteTool, MCP_PROTOCOL_VERSION, prefixToolName, splitPrefixedToolName } from './limits';
import { redactForLog, redactText } from '../../domain/security/redact';
import {
  AUTOMATIC_RUN_MESSAGE,
  loadCoreTokenExchangeConfig,
  NO_USER_AUTH_MESSAGE,
  TokenExchangeService,
  type TokenExchangeAdapter,
} from './tokenExchange';
import { McpUpstreamClient, UpstreamCallError, type UpstreamTool } from './upstream';
import {
  approvalRequestedMessage,
  argumentCapMessage,
  pendingCapMessage,
  consumeWriteApproval,
  findOrRecordWriteApproval,
} from './writeApproval';
import { renderToolContent, UNTRUSTED_NOTICE } from '../../domain/security/untrustedWrap';
import { repoAccessEnabled } from '../../adapters/env-config/repoAllowlistEnv';
import { REPO_ACCESS_TOOL, REQUEST_REPO_ACCESS_TOOL, requestRepoAccess } from '../../adapters/repo-access/repoAccess';
import type { DelegationAddStepHandler } from '../delegationActivities';

export const DELEGATION_ADD_STEP_TOOL_NAME = 'delegation_add_step';

export const DELEGATION_ADD_STEP_TOOL = {
  name: DELEGATION_ADD_STEP_TOOL_NAME,
  description:
    'Append a self-added step to the current delegation workflow. Requires non-empty id, title, kind ("agent" or "workflow"), dod (Definition of Done), and target entityRef.',
  inputSchema: {
    type: 'object',
    required: ['step'],
    properties: {
      step: {
        type: 'object',
        required: ['id', 'title', 'kind', 'entityRef', 'dod'],
        properties: {
          id: { type: 'string', minLength: 1 },
          title: { type: 'string', minLength: 1 },
          kind: { type: 'string', enum: ['agent', 'workflow'] },
          entityRef: { type: 'string', minLength: 1 },
          dod: { type: 'string', minLength: 1 },
          instructions: { type: 'string' },
          role: { type: 'string', enum: ['researcher', 'coder'] },
          requiresApproval: { type: 'boolean' },
          target: { type: 'object' },
          input: { type: 'object' },
        },
      },
    },
  },
} as const;

export type McpGatewayOptions = {
  config: McpGatewayConfig;
  /** Run-level context. Interim backing store; see {@link RunContextSource}. */
  runs: RunContextSource;
  calls: McpCallLogStore;
  env?: NodeJS.ProcessEnv;
  maxRequestBytes?: number;
  fetchImpl?: typeof fetch;
  /** Run rows, required when a token-exchange upstream is served. */
  runStore?: RunStore;
  /** Shared with activities so refresh and the gateway use one cache and one lock. */
  exchange?: TokenExchangeService;
  /** Optional IdP token exchange adapter used to build a TokenExchangeService when `exchange` is omitted. */
  exchangeAdapter?: TokenExchangeAdapter;
  now?: () => number;
  /** Audit rows for `request_repo_access`. Optional: the tool still updates the run list. */
  repoGrants?: RepoGrantStore;
  /** Optional handler exposing `delegation_add_step` to sandboxed agents inside delegation runs. */
  delegationAddStep?: DelegationAddStepHandler;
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
 * When the process has no upstream config and repository access is off, the
 * proxy does not mount this handler and POST /mcp returns 404.
 */
export class McpGateway {
  private readonly providers: Map<string, UpstreamAuthProvider>;
  private readonly maxRequestBytes: number;
  private readonly fetchImpl?: typeof fetch;

  constructor(private readonly options: McpGatewayOptions) {
    const env = options.env ?? process.env;
    const exchange = options.exchange ?? buildExchange(options, env);
    this.providers = new Map(
      options.config.upstreams.map(upstream => [
        upstream.name,
        createAuthProvider(upstream.auth, env, {
          exchange,
          upstreamName: upstream.name,
          upstreamUrl: upstream.url,
        }),
      ]),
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
        const auth = await this.authorize(upstream, ctx);
        if (!auth.ok) return [];
        try {
          const tools = await this.client(upstream, auth.headers).listTools();
          return tools.flatMap(tool => this.publishedTool(upstream, tool));
        } catch (error) {
          console.error(`mcp upstream ${upstream.name} tools/list skipped: ${this.safe(error, upstream)}`);
          return [];
        }
      }),
    );
    const tools = listed.flat();
    const builtIns: unknown[] = [];
    if (repoAccessEnabled(this.options.env ?? process.env)) {
      builtIns.push(REQUEST_REPO_ACCESS_TOOL);
    }
    if (this.options.delegationAddStep && this.options.runStore) {
      const runRec = await this.options.runStore.find(ctx.runId, { includeExpired: true });
      if (typeof runRec?.extra.delegationWorkflowId === 'string' && runRec.extra.delegationWorkflowId.trim()) {
        builtIns.push(DELEGATION_ADD_STEP_TOOL);
      }
    }
    return [...builtIns, ...tools];
  }

  private publishedTool(upstream: McpUpstreamConfig, tool: { name: string; description?: string; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }) {
    const allowlisted = upstream.tools.includes(tool.name);
    const namedWrite = upstream.writeTools.includes(tool.name);
    if (!allowlisted && !namedWrite) return [];
    const write = isWriteTool(tool.name, tool.annotations, upstream.writeTools);
    // Off keeps writes hidden. per-call lists them so the agent can request approval.
    if (write && upstream.writeApproval !== 'per-call') return [];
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
    if (name === REPO_ACCESS_TOOL && repoAccessEnabled(this.options.env ?? process.env)) {
      return this.callRepoAccess(run, ctx, args, started);
    }
    if (name === DELEGATION_ADD_STEP_TOOL_NAME && this.options.delegationAddStep) {
      return this.callDelegationAddStep(run, ctx, args, started);
    }
    const split = splitPrefixedToolName(name);
    const upstream = split ? this.options.config.upstreams.find(item => item.name === split.upstream) : undefined;
    const baseOf = (secrets: string[]) => ({
      runId: run.runId,
      initiator: ctx.initiator,
      upstream: split?.upstream ?? null,
      tool: split?.tool ?? name,
      params: redactForLog(args, secrets),
    });
    const deny = async (message: string, secrets = this.secretsFor(run.key, upstream)) => {
      await this.options.calls.append({
        ...baseOf(secrets),
        resultCount: 0,
        bytes: 0,
        durationMs: elapsed(started),
        outcome: 'denied' as const,
      });
      return toolError(message);
    };
    if (upstream) {
      const blocked = this.policyBlock(upstream, ctx);
      if (blocked) return deny(blocked);
    }
    if (!split || !upstream || !ctx.allowed.has(split.upstream)) {
      return deny(`Tool "${name}" is not available for this run.`);
    }
    const auth = await this.authorize(upstream, ctx);
    if (!auth.ok) return deny(auth.message);
    const secrets = this.secretsFor(run.key, upstream);
    const base = baseOf(secrets);
    const allowlisted = upstream.tools.includes(split.tool);
    const namedWrite = upstream.writeTools.includes(split.tool);
    if (!allowlisted && !namedWrite) return deny(`Tool "${name}" is not available for this run.`, secrets);
    // Named writes with approval off never touch the upstream and do not spend budget.
    if (namedWrite && upstream.writeApproval !== 'per-call') {
      return this.blocked(base, name, started);
    }

    let approvedWrite = false;
    let approvedCall: { upstream: string; tool: string; arguments: unknown } | undefined;
    let sharedClient: McpUpstreamClient | undefined;
    let prefetched: UpstreamTool[] | undefined;
    let prefetchError: unknown;
    if (upstream.writeApproval === 'per-call') {
      sharedClient = this.client(upstream, auth.headers);
      // Annotation writes are only known after tools/list. A named write is already known.
      if (!namedWrite) {
        try {
          prefetched = await sharedClient.listTools();
        } catch (error) {
          prefetchError = error;
        }
      }
      const meta = prefetched?.find(tool => tool.name === split.tool);
      const write = namedWrite || (meta !== undefined && isWriteTool(meta.name, meta.annotations, upstream.writeTools));
      if (write) {
        const gate = await this.gateWrite({
          upstream,
          tool: split.tool,
          name,
          args,
          base,
          secrets,
          started,
        });
        if (gate === 'approved') {
          approvedCall = { upstream: upstream.name, tool: split.tool, arguments: args };
        } else if (gate !== 'forward') {
          return gate;
        }
      }
    }

    let effectiveRunMaxCalls = this.options.config.limits.maxCallsPerRun;
    if (this.options.runStore) {
      const runRecord = await this.options.runStore.find(run.runId, { includeExpired: true });
      const override = runRecord?.extra.runMaxCalls;
      if (typeof override === 'number' && Number.isInteger(override) && override > 0) {
        effectiveRunMaxCalls = Math.min(effectiveRunMaxCalls, override);
      }
    }

    const reserved = await this.options.calls.reserveOrReject({
      ...base,
      maxCalls: upstream.limits.maxCallsPerRun,
      maxBytes: upstream.limits.maxRunBytes,
      runMaxCalls: effectiveRunMaxCalls,
      runMaxBytes: this.options.config.limits.maxRunBytes,
    });
    if (!reserved.ok) {
      // The approval was not consumed yet, so a call over the limit keeps it.
      const message =
        reserved.reason === 'calls'
          ? `Call limit of ${reserved.scope === 'run' ? effectiveRunMaxCalls : upstream.limits.maxCallsPerRun} per run reached.`
          : `Byte limit of ${reserved.scope === 'run' ? this.options.config.limits.maxRunBytes : upstream.limits.maxRunBytes} per run reached.`;
      return toolError(message);
    }

    if (approvedCall) {
      const runs = this.options.runStore;
      const consumed = runs ? await consumeWriteApproval(runs, { ...approvedCall, runId: base.runId }) : false;
      if (!consumed) {
        // Another call used the approval first. Release the reservation and ask again.
        await this.finish(reserved.id, 'blocked', 0, 0, started);
        const again = await this.gateWrite({ upstream, tool: split.tool, name, args, base, secrets, started });
        return again === 'approved' || again === 'forward' ? toolError(approvalRequestedMessage(name)) : again;
      }
      approvedWrite = true;
    }

    const client = sharedClient ?? this.client(upstream, auth.headers);
    try {
      const tools = prefetched ?? (prefetchError ? throwPrefetch(prefetchError) : await client.listTools());
      const meta = tools.find(tool => tool.name === split.tool);
      if (!meta) {
        await this.finish(reserved.id, 'error', 0, 0, started);
        return toolError(`Tool "${name}" is not provided by the upstream.`);
      }
      if (classifyTool(meta.name, meta.annotations, upstream.writeTools, approvedWrite) === 'blocked') {
        await this.finish(reserved.id, 'blocked', 0, 0, started);
        return toolError(writeOffMessage(name));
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
   * Why this upstream cannot be called before any token work, or undefined when a header
   * may still be minted. Automatic runs have no user identity.
   */
  private policyBlock(upstream: McpUpstreamConfig, ctx: McpRunAuthContext): string | undefined {
    const provider = this.providers.get(upstream.name);
    if (!provider?.needsUser) return undefined;
    if (!ctx.verified || !ctx.initiator) {
      return AUTOMATIC_RUN_MESSAGE(upstream.name);
    }
    if (ctx.trigger === 'automatic') {
      // Dispatched by a person whose grant was verified, but no ticket arrived
      // (for example the chat side has token exchange off).
      return NO_USER_AUTH_MESSAGE(upstream.name);
    }
    return undefined;
  }

  private async authorize(upstream: McpUpstreamConfig, ctx: McpRunAuthContext): Promise<AuthHeadersResult> {
    const blocked = this.policyBlock(upstream, ctx);
    if (blocked) return { ok: false, message: blocked };
    const provider = this.providers.get(upstream.name);
    if (!provider) return { ok: false, message: `no auth provider for upstream ${upstream.name}` };
    return provider.headers(ctx);
  }

  private async callRepoAccess(
    run: RunKeyRecord,
    ctx: McpRunAuthContext,
    args: unknown,
    started: number,
  ) {
    const secrets = this.secretsFor(run.key);
    const base = {
      runId: run.runId,
      initiator: ctx.initiator,
      upstream: null as string | null,
      tool: REPO_ACCESS_TOOL,
      params: redactForLog(args, secrets),
    };
    const runs = this.options.runStore;
    if (!runs) {
      await this.options.calls.append({
        ...base,
        resultCount: 0,
        bytes: 0,
        durationMs: elapsed(started),
        outcome: 'denied',
      });
      return toolError('Repository access cannot be recorded because the run store is not configured.');
    }
    const result = await requestRepoAccess(runs, this.options.repoGrants, {
      runId: run.runId,
      arguments: args,
      secrets,
      now: this.options.now?.() ?? Date.now(),
    });
    await this.options.calls.append({
      ...base,
      resultCount: 0,
      bytes: 0,
      durationMs: elapsed(started),
      outcome: result.outcome,
    });
    return result.isError ? toolError(result.text) : { content: [{ type: 'text', text: result.text }], isError: false };
  }

  private async callDelegationAddStep(
    run: RunKeyRecord,
    ctx: McpRunAuthContext,
    args: unknown,
    started: number,
  ) {
    const secrets = this.secretsFor(run.key);
    const base = {
      runId: run.runId,
      initiator: ctx.initiator,
      upstream: null as string | null,
      tool: DELEGATION_ADD_STEP_TOOL_NAME,
      params: redactForLog(args, secrets),
    };
    const handler = this.options.delegationAddStep;
    if (!handler) {
      await this.options.calls.append({
        ...base,
        resultCount: 0,
        bytes: 0,
        durationMs: elapsed(started),
        outcome: 'denied',
      });
      return toolError(`Tool "${DELEGATION_ADD_STEP_TOOL_NAME}" is not available for this run.`);
    }
    const step = asRecord(args)?.step ?? args;
    try {
      const result = await handler(run.runId, step);
      const text = JSON.stringify(result);
      await this.options.calls.append({
        ...base,
        resultCount: 1,
        bytes: Buffer.byteLength(text, 'utf8'),
        durationMs: elapsed(started),
        outcome: 'success',
      });
      return { content: [{ type: 'text', text }], isError: false };
    } catch (error) {
      const message = redactText(error instanceof Error ? error.message : 'failed to add delegation step', secrets);
      await this.options.calls.append({
        ...base,
        resultCount: 0,
        bytes: 0,
        durationMs: elapsed(started),
        outcome: 'denied',
      });
      return toolError(message);
    }
  }

  /**
   * Per-call writes: do not forward and do not wait here. An unused identical
   * approval is consumed and the caller forwards once. Anything else is logged
   * as `blocked` and does not spend the call budget.
   */
  private async gateWrite(input: {
    upstream: McpUpstreamConfig;
    tool: string;
    name: string;
    args: unknown;
    base: { runId: string; initiator: string | null; upstream: string | null; tool: string; params: unknown };
    secrets: string[];
    started: number;
  }): Promise<'approved' | 'forward' | ReturnType<typeof toolError>> {
    const runs = this.options.runStore;
    if (!runs) {
      return this.blocked(
        input.base,
        input.name,
        input.started,
        'Write approval cannot be recorded because the run store is not configured.',
      );
    }
    const outcome = await findOrRecordWriteApproval(runs, {
      runId: input.base.runId,
      upstream: input.upstream.name,
      tool: input.tool,
      arguments: input.args,
      secrets: input.secrets,
      now: this.options.now?.() ?? Date.now(),
      id: randomUUID(),
    });
    if (outcome.kind === 'approved') return 'approved';
    if (outcome.kind === 'forward') return 'forward';
    const message =
      outcome.kind === 'capped'
        ? pendingCapMessage()
        : outcome.kind === 'too_large'
          ? argumentCapMessage()
          : outcome.kind === 'missing'
            ? 'Write approval cannot be recorded because this run has no run row.'
            : approvalRequestedMessage(input.name);
    return this.blocked(input.base, input.name, input.started, message);
  }

  private async blocked(
    base: { runId: string; initiator: string | null; upstream: string | null; tool: string; params: unknown },
    name: string,
    started: number,
    message = writeOffMessage(name),
  ) {
    await this.options.calls.append({
      ...base,
      resultCount: 0,
      bytes: 0,
      durationMs: elapsed(started),
      outcome: 'blocked',
    });
    return toolError(message);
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

  private client(upstream: McpUpstreamConfig, headers: Record<string, string>): McpUpstreamClient {
    return new McpUpstreamClient({
      url: upstream.url,
      headers,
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

function buildExchange(options: McpGatewayOptions, env: NodeJS.ProcessEnv): TokenExchangeService | undefined {
  const needsExchange = options.config.upstreams.some(
    upstream => upstream.auth.type === 'token-exchange',
  );
  if (!needsExchange) return undefined;
  const config = loadCoreTokenExchangeConfig(env);
  if (!config) {
    throw new Error(
      'a token-exchange upstream requires TOKEN_EXCHANGE_ENABLED=true plus TOKEN_EXCHANGE_KEY and a configured token exchange adapter',
    );
  }
  if (!options.runStore) throw new Error('token exchange requires the run store');
  if (!options.exchangeAdapter) {
    throw new Error('token exchange requires an injected TokenExchangeService or TokenExchangeAdapter');
  }
  return new TokenExchangeService({
    config,
    adapter: options.exchangeAdapter,
    runs: options.runStore,
    now: options.now,
  });
}

function elapsed(started: number): number {
  return Math.max(0, Date.now() - started);
}

function throwPrefetch(error: unknown): never {
  throw error;
}

function writeOffMessage(name: string): string {
  return `Tool "${name}" is a write tool, and this upstream does not allow write tools.`;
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
