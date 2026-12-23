import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { McpCallLogStore, McpCallOutcome, RepoGrantStore, RunKeyRecord, RunStore } from '../../domain/ledger/ports';
import { redactForLog, redactText } from '../../domain/security/redact';
import { renderToolContent, UNTRUSTED_NOTICE } from '../../domain/security/untrustedWrap';
import { isRecord } from '../../domain/shared/record';
import { rewriteCyclicInputSchema } from '../../domain/shared/rewriteCyclicInputSchema';
import type { DelegationAddStepHandler } from '../../usecases/delegation/addStep';
import type { TokenExchangeAdapter, UpstreamTokenResult } from '../../usecases/ports/tokenExchange';
import { repoAccessEnabled } from '../env-config/repoAllowlistEnv';
import { REPO_ACCESS_TOOL, REQUEST_REPO_ACCESS_TOOL, requestRepoAccess } from '../repo-access/repoAccess';
import {
  AUTOMATIC_RUN_MESSAGE,
  loadCoreTokenExchangeConfig,
  NO_USER_AUTH_MESSAGE,
  TokenExchangeService,
} from '../token-exchange/tokenExchangeService';
import type { McpGatewayConfig, McpUpstreamConfig } from './config';
import {
  DEFAULT_MAX_MCP_REQUEST_BYTES,
  isWriteTool,
  MCP_PROTOCOL_VERSION,
  prefixToolName,
  splitPrefixedToolName,
} from './limits';
import type { RunContextSource } from './runContext';
import { createAuthProvider, type McpRunAuthContext, type UpstreamAuthProvider } from './upstreamAuth';
import { McpUpstreamClient, UpstreamCallError, type UpstreamTool } from './upstreamClient';
import {
  approvalRequestedMessage,
  argumentCapMessage,
  consumeWriteApproval,
  findOrRecordWriteApproval,
  pendingCapMessage,
} from './writeApprovalStore';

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
  /** Looks up the initiator, trigger and upstreams of a run. */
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

type FinalOutcome = Exclude<McpCallOutcome, 'pending'>;

type RunAccess = McpRunAuthContext & { allowed: ReadonlySet<string> };

/** One tool call as it appears in the call log, with its start time. */
type LoggedCall = {
  started: number;
  row: { runId: string; initiator: string | null; upstream: string | null; tool: string; params: unknown };
};

/**
 * Stateless MCP Streamable HTTP endpoint. No Mcp-Session-Id is issued.
 * JSON responses only. The sandbox run key is checked here and never sent upstream.
 *
 * When the process has no upstream config and repository access is off, the
 * proxy does not mount this handler and POST /mcp returns 404.
 */
export class McpGateway {
  private readonly providers: Map<string, UpstreamAuthProvider>;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly options: McpGatewayOptions) {
    this.env = options.env ?? process.env;
    const exchange = options.exchange ?? buildExchange(options, this.env);
    this.providers = new Map(
      options.config.upstreams.map(upstream => [
        upstream.name,
        createAuthProvider(upstream.auth, this.env, {
          exchange,
          upstreamName: upstream.name,
          upstreamUrl: upstream.url,
        }),
      ]),
    );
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
      return writeJson(res, 405, rpcError(null, -32600, 'Method Not Allowed'), { allow: 'POST' });
    }
    const run = await auth.authenticate();
    if (!run) return writeJson(res, 401, { error: { message: 'unknown or expired key' } });
    const maxBytes = this.options.maxRequestBytes ?? DEFAULT_MAX_MCP_REQUEST_BYTES;
    const text = await readBody(req, maxBytes);
    if (text === undefined) {
      writeJson(res, 413, rpcError(null, -32600, `request body exceeds ${maxBytes} bytes`));
      req.destroy();
      return;
    }
    const parsed = parseRpc(text);
    if ('error' in parsed) return writeJson(res, 400, parsed);
    const { id, method, params } = parsed;
    if (method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (id === undefined) return writeJson(res, 400, rpcError(null, -32600, 'Invalid Request'));
    const result = await this.answer(run, method, params);
    writeJson(res, 200, result ? { jsonrpc: '2.0', id, result } : rpcError(id, -32601, 'Method not found'));
  }

  /** The result of one JSON-RPC request, or undefined for an unknown method. */
  private async answer(run: RunKeyRecord, method: string, params: unknown): Promise<object | undefined> {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'code-agent-mcp', version: '0.0.1' },
          instructions: UNTRUSTED_NOTICE,
        };
      case 'ping':
        return {};
      case 'tools/list': {
        const access = await this.runAccess(run);
        // Every tool is on the first page, so any cursor is past the end.
        return { tools: hasCursor(params) ? [] : await this.listTools(access) };
      }
      case 'tools/call':
        return this.callTool(run, await this.runAccess(run), params);
      default:
        return undefined;
    }
  }

  private async runAccess(run: RunKeyRecord): Promise<RunAccess> {
    const context = await this.options.runs.get(run.runId);
    return {
      runId: run.runId,
      initiator: context?.initiator ?? null,
      verified: context?.verified === true,
      trigger: context?.trigger ?? 'automatic',
      allowed: new Set(context?.upstreams ?? []),
    };
  }

  private async listTools(ctx: RunAccess) {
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
    const builtIns: unknown[] = repoAccessEnabled(this.env) ? [REQUEST_REPO_ACCESS_TOOL] : [];
    if (this.options.delegationAddStep) {
      const run = await this.options.runStore?.find(ctx.runId, { includeExpired: true });
      const parent = run?.extra.delegationWorkflowId;
      if (typeof parent === 'string' && parent.trim()) builtIns.push(DELEGATION_ADD_STEP_TOOL);
    }
    return [...builtIns, ...listed.flat()];
  }

  private publishedTool(upstream: McpUpstreamConfig, tool: UpstreamTool) {
    if (!isConfiguredTool(upstream, tool.name)) return [];
    // Off keeps writes hidden. per-call lists them so the agent can request approval.
    const write = isWriteTool(tool.name, tool.annotations, upstream.writeTools);
    if (write && upstream.writeApproval !== 'per-call') return [];
    return [
      {
        name: prefixToolName(upstream.name, tool.name),
        ...(tool.description ? { description: tool.description } : {}),
        // Cyclic refs are rewritten for the agent. tools/call still forwards the raw arguments.
        inputSchema: tool.inputSchema == null ? { type: 'object' } : rewriteCyclicInputSchema(tool.inputSchema),
      },
    ];
  }

  private async callTool(run: RunKeyRecord, ctx: RunAccess, params: unknown) {
    const { name: rawName, arguments: args = {} } = isRecord(params) ? params : {};
    const name = typeof rawName === 'string' ? rawName : '';
    const logged = (tool: string, secrets: readonly string[], upstream: string | null = null): LoggedCall => ({
      started,
      row: { runId: run.runId, initiator: ctx.initiator, upstream, tool, params: redactForLog(args ?? {}, secrets) },
    });
    const started = Date.now();
    if (!name || !isRecord(args)) {
      const message = name ? 'Tool arguments must be an object.' : 'Tool name is required.';
      return this.refuse(logged(name || '(missing)', [run.key]), 'denied', message);
    }
    if (name === REPO_ACCESS_TOOL && repoAccessEnabled(this.env)) {
      return this.callRepoAccess(run, args, logged(name, [run.key]));
    }
    if (name === DELEGATION_ADD_STEP_TOOL_NAME && this.options.delegationAddStep) {
      return this.callDelegationAddStep(this.options.delegationAddStep, run, args, logged(name, [run.key]));
    }

    const split = splitPrefixedToolName(name);
    const upstream = this.options.config.upstreams.find(item => item.name === split?.upstream);
    // An exchanged token becomes a secret during `authorize`, so secrets are read again after it.
    const log = () => logged(split?.tool ?? name, this.secretsFor(run.key, upstream), split?.upstream);
    const unavailable = `Tool "${name}" is not available for this run.`;
    const blocked = upstream && this.policyBlock(upstream, ctx);
    if (blocked) return this.refuse(log(), 'denied', blocked);
    if (!split || !upstream || !ctx.allowed.has(split.upstream)) return this.refuse(log(), 'denied', unavailable);
    const auth = await this.authorize(upstream, ctx);
    if (!auth.ok) return this.refuse(log(), 'denied', auth.message);
    if (!isConfiguredTool(upstream, split.tool)) return this.refuse(log(), 'denied', unavailable);
    return this.callUpstream({
      name,
      tool: split.tool,
      args,
      upstream,
      client: this.client(upstream, auth.headers),
      call: log(),
      secrets: this.secretsFor(run.key, upstream),
    });
  }

  private async callUpstream(input: UpstreamToolCall) {
    const { name, tool, args, upstream, client, call, secrets } = input;
    const { runId } = call.row;
    const namedWrite = upstream.writeTools.includes(tool);
    const perCall = upstream.writeApproval === 'per-call';
    // Named writes with approval off never touch the upstream and do not spend budget.
    if (namedWrite && !perCall) return this.refuse(call, 'blocked', writeOffMessage(name));

    // Annotation writes are only known after tools/list. A named write is already known.
    // A failed listing is reported below, after the call is reserved.
    const listing = perCall && !namedWrite ? client.listTools() : undefined;
    const listed = (await listing?.catch(() => undefined))?.find(item => item.name === tool);
    const needsApproval = perCall && (namedWrite || isWriteTool(tool, listed?.annotations, upstream.writeTools));
    if (needsApproval) {
      const refused = await this.requestWriteApproval(input);
      if (refused) return refused;
    }

    const runLimits = this.options.config.limits;
    const runMaxCalls = await this.runCallLimit(runId);
    const reserved = await this.options.calls.reserveOrReject({
      ...call.row,
      maxCalls: upstream.limits.maxCallsPerRun,
      maxBytes: upstream.limits.maxRunBytes,
      runMaxCalls,
      runMaxBytes: runLimits.maxRunBytes,
    });
    if (!reserved.ok) {
      // The approval was not consumed yet, so a call over the limit keeps it.
      const runScope = reserved.scope === 'run';
      return toolError(
        reserved.reason === 'calls'
          ? `Call limit of ${runScope ? runMaxCalls : upstream.limits.maxCallsPerRun} per run reached.`
          : `Byte limit of ${runScope ? runLimits.maxRunBytes : upstream.limits.maxRunBytes} per run reached.`,
      );
    }
    const finish = (outcome: FinalOutcome, bytes = 0, resultCount = 0) =>
      this.options.calls.finalize(reserved.id, { outcome, bytes, resultCount, durationMs: elapsed(call.started) });

    if (needsApproval) {
      const runs = this.options.runStore;
      const approved = { runId, upstream: upstream.name, tool, arguments: args };
      if (!runs || !(await consumeWriteApproval(runs, approved))) {
        // Another call used the approval first. Release the reservation and ask again.
        await finish('blocked');
        return (await this.requestWriteApproval(input)) ?? toolError(approvalRequestedMessage(name));
      }
    }

    try {
      const tools = await (listing ?? client.listTools());
      const meta = tools.find(item => item.name === tool);
      if (!meta) {
        await finish('error');
        return toolError(`Tool "${name}" is not provided by the upstream.`);
      }
      if (!needsApproval && isWriteTool(tool, meta.annotations, upstream.writeTools)) {
        await finish('blocked');
        return toolError(writeOffMessage(name));
      }
      const result = await client.callTool(tool, args);
      const rendered = renderToolContent(name, result.content, text => redactText(text, secrets));
      await finish(result.isError ? 'error' : 'success', result.bytes, rendered.resultCount);
      return { content: [{ type: 'text', text: rendered.text }], isError: result.isError };
    } catch (error) {
      const failure = failureOf(error, upstream);
      await finish(failure.outcome, failure.bytes);
      console.error(`mcp upstream ${upstream.name} tools/call ${failure.outcome}: ${this.safe(error, upstream, secrets)}`);
      return toolError(failure.message);
    }
  }

  /** The gateway limit, lowered by the run's own limit when it has one. */
  private async runCallLimit(runId: string): Promise<number> {
    const { maxCallsPerRun } = this.options.config.limits;
    const run = await this.options.runStore?.find(runId, { includeExpired: true });
    const override = run?.extra.runMaxCalls;
    const isValid = typeof override === 'number' && Number.isInteger(override) && override > 0;
    return isValid ? Math.min(maxCallsPerRun, override) : maxCallsPerRun;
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

  private async authorize(upstream: McpUpstreamConfig, ctx: McpRunAuthContext): Promise<UpstreamTokenResult> {
    const blocked = this.policyBlock(upstream, ctx);
    if (blocked) return { ok: false, message: blocked };
    const provider = this.providers.get(upstream.name);
    if (!provider) return { ok: false, message: `no auth provider for upstream ${upstream.name}` };
    return provider.headers(ctx);
  }

  private async callRepoAccess(run: RunKeyRecord, args: unknown, call: LoggedCall) {
    const runs = this.options.runStore;
    if (!runs) {
      const message = 'Repository access cannot be recorded because the run store is not configured.';
      return this.refuse(call, 'denied', message);
    }
    const result = await requestRepoAccess(runs, this.options.repoGrants, {
      runId: run.runId,
      arguments: args,
      secrets: [run.key],
      now: this.options.now?.() ?? Date.now(),
    });
    await this.log(call, result.outcome);
    return { content: [{ type: 'text', text: result.text }], isError: result.isError };
  }

  private async callDelegationAddStep(
    addStep: DelegationAddStepHandler,
    run: RunKeyRecord,
    args: Record<string, unknown>,
    call: LoggedCall,
  ) {
    try {
      const text = JSON.stringify(await addStep(run.runId, args.step ?? args));
      await this.log(call, 'success', Buffer.byteLength(text, 'utf8'), 1);
      return { content: [{ type: 'text', text }], isError: false };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'failed to add delegation step';
      return this.refuse(call, 'denied', redactText(message, [run.key]));
    }
  }

  /**
   * Per-call writes: do not forward and do not wait here. Returns undefined when
   * an unused identical approval exists; the caller consumes it and forwards once.
   * Anything else is logged as `blocked` and does not spend the call budget.
   */
  private async requestWriteApproval({ name, tool, args, upstream, call, secrets }: UpstreamToolCall) {
    const runs = this.options.runStore;
    if (!runs) {
      const message = 'Write approval cannot be recorded because the run store is not configured.';
      return this.refuse(call, 'blocked', message);
    }
    const outcome = await findOrRecordWriteApproval(runs, {
      runId: call.row.runId,
      upstream: upstream.name,
      tool,
      arguments: args,
      secrets,
      now: this.options.now?.() ?? Date.now(),
      id: randomUUID(),
    });
    if (outcome === 'approved') return undefined;
    const messages = {
      pending: approvalRequestedMessage(name),
      capped: pendingCapMessage(),
      too_large: argumentCapMessage(),
      missing: 'Write approval cannot be recorded because this run has no run row.',
    };
    return this.refuse(call, 'blocked', messages[outcome]);
  }

  /** Records a call that did not reserve budget. */
  private async log(call: LoggedCall, outcome: FinalOutcome, bytes = 0, resultCount = 0): Promise<void> {
    await this.options.calls.append({
      ...call.row,
      resultCount,
      bytes,
      durationMs: elapsed(call.started),
      outcome,
    });
  }

  private async refuse(call: LoggedCall, outcome: 'denied' | 'blocked', message: string) {
    await this.log(call, outcome);
    return toolError(message);
  }

  private client(upstream: McpUpstreamConfig, headers: Record<string, string>): McpUpstreamClient {
    return new McpUpstreamClient({
      url: upstream.url,
      headers,
      timeoutMs: upstream.limits.timeoutMs,
      maxResponseBytes: upstream.limits.maxResponseBytes,
      fetchImpl: this.options.fetchImpl,
    });
  }

  private secretsFor(runKey: string, upstream?: McpUpstreamConfig): string[] {
    return [runKey, ...(this.providers.get(upstream?.name ?? '')?.secrets() ?? [])];
  }

  private everySecret(): string[] {
    return [...this.providers.values()].flatMap(provider => provider.secrets());
  }

  private safe(error: unknown, upstream: McpUpstreamConfig, extra: readonly string[] = []): string {
    const message = error instanceof Error ? error.message : 'upstream failed';
    return redactText(message, [...(this.providers.get(upstream.name)?.secrets() ?? []), ...extra]);
  }
}

type UpstreamToolCall = {
  /** Prefixed tool name, as the agent sees it. */
  name: string;
  /** Tool name on the upstream. */
  tool: string;
  args: Record<string, unknown>;
  upstream: McpUpstreamConfig;
  client: McpUpstreamClient;
  call: LoggedCall;
  secrets: string[];
};

function isConfiguredTool(upstream: McpUpstreamConfig, tool: string): boolean {
  return upstream.tools.includes(tool) || upstream.writeTools.includes(tool);
}

function failureOf(
  error: unknown,
  { limits }: McpUpstreamConfig,
): { outcome: 'timeout' | 'over_limit' | 'error'; bytes: number; message: string } {
  if (error instanceof UpstreamCallError && error.kind === 'timeout') {
    return { outcome: 'timeout', bytes: 0, message: `Upstream call timed out after ${limits.timeoutMs} ms.` };
  }
  if (error instanceof UpstreamCallError && error.kind === 'too_large' && error.method === 'tools/call') {
    const message = `Upstream response exceeded the ${limits.maxResponseBytes} byte limit.`;
    return { outcome: 'over_limit', bytes: error.bytes, message };
  }
  return { outcome: 'error', bytes: 0, message: 'Upstream call failed.' };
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

function writeOffMessage(name: string): string {
  return `Tool "${name}" is a write tool, and this upstream does not allow write tools.`;
}

function toolError(text: string) {
  return { content: [{ type: 'text', text }], isError: true };
}

function hasCursor(params: unknown): boolean {
  return isRecord(params) && typeof params.cursor === 'string' && params.cursor.length > 0;
}

type RpcRequest = { method: string; id?: RpcId; params?: unknown };

/** The request, or the JSON-RPC error to answer with. */
function parseRpc(text: string): RpcRequest | ReturnType<typeof rpcError> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return rpcError(null, -32700, 'Parse error');
  }
  if (Array.isArray(parsed)) return rpcError(null, -32600, 'Batch requests are not supported');
  const { jsonrpc, method, id: rawId, params } = isRecord(parsed) ? parsed : {};
  const id = normalizeId(rawId);
  if (jsonrpc !== '2.0' || typeof method !== 'string' || !method) {
    return rpcError(id ?? null, -32600, 'Invalid Request');
  }
  if (rawId !== undefined && id === undefined) return rpcError(null, -32600, 'Invalid Request');
  return { method, id, params };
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

/** The body text, or undefined when it is larger than `limit` bytes. */
async function readBody(req: IncomingMessage, limit: number): Promise<string | undefined> {
  if (Number(req.headers['content-length']) > limit) return undefined;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const part of req) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    total += chunk.length;
    if (total > limit) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}
