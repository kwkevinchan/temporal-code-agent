import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { DEFAULT_MAX_PATCH_BYTES, type PatchRef } from '../config';
import { isWorkspaceError, isWorkspaceId } from '../workspaceTypes';
import {
  DelegationStepRequestError,
  type DelegationAddStepHandler,
} from './delegationActivities';
import { createStaticLlmAuthProvider, type LlmAuthProvider } from './llmAuth';
import type { McpGateway } from './mcp/gateway';
import { MemoryRunKeyStore, type RunKeyStore } from './store';

/**
 * The only place that holds the LLM credentials. The sandbox gets a short-lived key per
 * run, good for this proxy only. The proxy picks the model, caps the tokens of
 * one run and refuses a key after it is revoked or expired.
 */
export type ProxyOptions = {
  /** Upstream OpenAI-compatible base URL, e.g. https://api.example.com/v1 */
  upstreamBaseUrl: string;
  /** Static upstream API key (mutually exclusive with `upstreamAuth`). */
  upstreamKey?: string;
  /** Dynamic upstream bearer token provider (e.g. OAuth 2.0 client_credentials). */
  upstreamAuth?: LlmAuthProvider;
  /** The model every request is rewritten to, whatever the client asked for. */
  model: string;
  now?: () => number;
  /** Optional fetch implementation for upstream LLM calls (defaults to global fetch). */
  fetchImpl?: typeof fetch;
  /** Backing store for run keys and token usage (defaults to in-memory). */
  runKeyStore?: RunKeyStore;
  /** Serves GET /bundle/<repo>/<encoded-branch>[?baseCommit=<sha>] to a holder of a live run key. */
  bundle?: (repo: string, branch: string, baseCommit?: string) => Promise<Buffer>;
  /**
   * Validates an optional `?baseCommit=<sha>` query parameter on `GET /bundle/...`.
   * Fail-closed: whenever `baseCommit` is supplied, the proxy refuses the request
   * with 403 unless this callback returns `undefined`.
   */
  authorizeBundleBaseCommit?: (
    runId: string,
    repo: string,
    branch: string,
    baseCommit: string,
  ) => Promise<string | undefined>;
  /** Accepts POST /patches from a holder of a live run key so patches stay out of workflow history. */
  savePatch?: (data: Buffer) => Promise<PatchRef>;
  /** Maximum accepted bytes on POST /patches (defaults to DEFAULT_MAX_PATCH_BYTES). */
  maxPatchBytes?: number;
  /**
   * Serves workspace snapshot upload (`POST /workspaces/:id/snapshots`),
   * download (`GET /workspaces/:id/snapshots/latest`), and lease heartbeat
   * (`POST /workspaces/:id/heartbeat`) for holders of a live run key.
   */
  workspaceSnapshots?: {
    save(args: { runId: string; workspaceId: string; leaseId: string; data: Buffer }): Promise<PatchRef>;
    readLatest(args: { runId: string; workspaceId: string }): Promise<Buffer | undefined>;
    heartbeat?(args: { runId: string; workspaceId: string; leaseId: string }): Promise<unknown>;
    maxBytes?: number;
  };
  /**
   * MCP gateway. Absent means the gateway is disabled: `/mcp` returns 404 and
   * sandboxes are not given an `mcpUrl`. Present when MCP upstreams are
   * configured, or when repository access is on and only the built-in tool is served.
   */
  mcp?: McpGateway;
  /**
   * Optional run-key-authenticated handler for `POST /delegation/steps`, allowing
   * sandboxed agents to submit self-added steps to their parent `delegationWorkflow`.
   */
  delegationAddStep?: DelegationAddStepHandler;
  /**
   * Repository-access checks. Absent keeps today's bundle rule: any live run
   * key may download any repository the bundle function accepts.
   */
  repoAccess?: {
    /** An error message refuses the download with 403. Undefined allows it. */
    authorizeBundle(runId: string, repo: string, branch: string): Promise<string | undefined>;
    /** Called after a successful body. Must not fail the response. */
    recordDownload?(runId: string, repo: string, branch: string): Promise<void>;
    /** Granted repositories for GET /repos. An empty list is still 200. */
    listRepos(runId: string): Promise<Array<{ repo: string; branch: string; bundleUrl: string }>>;
  };
};

export class LlmProxy {
  private readonly runKeys: RunKeyStore;
  private server?: Server;
  private readonly now: () => number;
  private readonly auth: LlmAuthProvider;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: ProxyOptions) {
    if (options.upstreamKey && options.upstreamAuth) {
      throw new Error('LlmProxy accepts either upstreamKey or upstreamAuth, not both');
    }
    if (!options.upstreamKey && !options.upstreamAuth) {
      throw new Error('LlmProxy requires either upstreamKey or upstreamAuth');
    }
    this.now = options.now ?? Date.now;
    this.runKeys = options.runKeyStore ?? new MemoryRunKeyStore(this.now);
    this.auth = options.upstreamAuth ?? createStaticLlmAuthProvider(options.upstreamKey!);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** Shared upstream auth provider (reused by orchestrator activities such as repo memory). */
  get upstreamAuthProvider(): LlmAuthProvider {
    return this.auth;
  }

  /** A new key for one run. `runId` is the Temporal workflow id plus attempt. */
  issue(runId: string, ttlMs: number, maxTokens: number): Promise<string> {
    return this.runKeys.issue(runId, ttlMs, maxTokens);
  }

  revoke(runId: string): Promise<{ used: number; key: string } | undefined> {
    return this.runKeys.revoke(runId);
  }

  listen(port: number, host = '0.0.0.0'): Promise<number> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(error => {
        console.error('proxy error', error instanceof Error ? error.message : 'unknown error');
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream failed' } }));
      });
    });
    return new Promise(resolve => {
      this.server!.listen(port, host, () => resolve((this.server!.address() as { port: number }).port));
    });
  }

  close(): Promise<void> {
    return new Promise(resolve => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  private deny(res: ServerResponse, status: number, message: string, code?: string) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { ...(code !== undefined ? { code } : {}), message } }));
  }

  private runFromBearer(req: IncomingMessage) {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    return this.runKeys.findByKey(token);
  }

  private payloadTooLarge(res: ServerResponse, limit: number) {
    res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ error: { message: `patch is larger than ${limit} bytes` } }));
  }

  private async postChatCompletions(bodyJson: string, token: string): Promise<Response> {
    return this.fetchImpl(`${this.options.upstreamBaseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: bodyJson,
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    if (req.method === 'GET' && req.url === '/health') return void res.writeHead(200).end('ok');
    if (isMcpPath(req.url)) {
      if (!this.options.mcp) return this.deny(res, 404, 'mcp gateway is disabled');
      return this.options.mcp.handle(req, res, {
        authenticate: async () => {
          const holder = await this.runFromBearer(req);
          if (!holder || holder.revoked || this.now() > holder.expiresAt) return undefined;
          return holder;
        },
      });
    }
    if (req.method === 'POST' && req.url?.split('?')[0] === '/delegation/steps' && this.options.delegationAddStep) {
      const holder = await this.runFromBearer(req);
      if (!holder || holder.revoked || this.now() > holder.expiresAt) {
        return this.deny(res, 401, 'unknown or expired key');
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const maxStepBytes = 64 * 1024;
      for await (const part of req) {
        const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
        total += buf.length;
        if (total > maxStepBytes) return this.deny(res, 413, 'delegation step payload too large');
        chunks.push(buf);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return this.deny(res, 400, 'invalid json body');
      }
      const rawStep =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'step' in (parsed as Record<string, unknown>)
          ? (parsed as Record<string, unknown>).step
          : parsed;
      try {
        const result = await this.options.delegationAddStep(holder.runId, rawStep);
        const body = JSON.stringify(result);
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
        return void res.end(body);
      } catch (error) {
        if (error instanceof DelegationStepRequestError) {
          return this.deny(res, error.statusCode, error.message, error.code);
        }
        return this.deny(res, 400, error instanceof Error ? error.message : String(error));
      }
    }
    if (req.method === 'GET' && req.url?.split('?')[0] === '/repos' && this.options.repoAccess) {
      const holder = await this.runFromBearer(req);
      if (!holder || holder.revoked || this.now() > holder.expiresAt) return this.deny(res, 401, 'unknown or expired key');
      const repos = await this.options.repoAccess.listRepos(holder.runId);
      const body = JSON.stringify({ repos });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      return void res.end(body);
    }
    const [reqPath, reqQuery] = (req.url ?? '').split('?');
    const bundle = req.method === 'GET' ? /^\/bundle\/(.+)\/([^/]+)$/.exec(reqPath) : null;
    if (bundle && this.options.bundle) {
      const holder = await this.runFromBearer(req);
      if (!holder || holder.revoked || this.now() > holder.expiresAt) return this.deny(res, 401, 'unknown or expired key');
      const repo = bundle[1];
      const branch = decodeURIComponent(bundle[2]);
      const params = reqQuery ? new URLSearchParams(reqQuery) : undefined;
      const hasBaseCommit = params?.has('baseCommit') === true;
      const baseCommit = hasBaseCommit ? params!.get('baseCommit')?.trim() ?? '' : undefined;
      if (this.options.repoAccess) {
        const denial = await this.options.repoAccess.authorizeBundle(holder.runId, repo, branch);
        if (denial) return this.deny(res, 403, denial);
      }
      if (hasBaseCommit) {
        if (!baseCommit || !this.options.authorizeBundleBaseCommit) {
          return this.deny(res, 403, 'baseCommit is not authorized for this run');
        }
        const commitDenial = await this.options.authorizeBundleBaseCommit(holder.runId, repo, branch, baseCommit);
        if (commitDenial) return this.deny(res, 403, commitDenial);
      }
      try {
        const data = await this.options.bundle(repo, branch, baseCommit);
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': data.length });
        res.end(data);
        if (this.options.repoAccess?.recordDownload) {
          await this.options.repoAccess.recordDownload(holder.runId, repo, branch).catch(error => {
            console.error('bundle download audit failed', error instanceof Error ? error.message : error);
          });
        }
        return;
      } catch (error) {
        return this.deny(res, 403, (error as Error).message);
      }
    }
    const wsHeartbeat =
      req.method === 'POST' ? /^\/workspaces\/([^/]+)\/heartbeat$/.exec(reqPath) : null;
    if (wsHeartbeat && this.options.workspaceSnapshots?.heartbeat) {
      const holder = await this.runFromBearer(req);
      if (!holder || holder.revoked || this.now() > holder.expiresAt) return this.deny(res, 401, 'unknown or expired key');
      const workspaceId = decodeURIComponent(wsHeartbeat[1]);
      if (!isWorkspaceId(workspaceId)) return this.deny(res, 404, 'workspace not found', 'workspace_not_found');
      const leaseId = String(req.headers['x-workspace-lease-id'] ?? '').trim();
      if (!leaseId) return this.deny(res, 400, 'missing x-workspace-lease-id header');
      try {
        const lease = await this.options.workspaceSnapshots.heartbeat({
          runId: holder.runId,
          workspaceId,
          leaseId,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        return void res.end(JSON.stringify(lease));
      } catch (error) {
        if (isWorkspaceError(error)) {
          const status =
            error.code === 'workspace_not_found'
              ? 404
              : error.code === 'workspace_expired' || error.code === 'workspace_destroyed'
                ? 410
                : 409;
          return this.deny(res, status, error.message, error.code);
        }
        return this.deny(res, 400, (error as Error).message);
      }
    }
    const wsSnapshotUpload =
      req.method === 'POST' ? /^\/workspaces\/([^/]+)\/snapshots$/.exec(req.url?.split('?')[0] ?? '') : null;
    if (wsSnapshotUpload && this.options.workspaceSnapshots) {
      const holder = await this.runFromBearer(req);
      if (!holder || holder.revoked || this.now() > holder.expiresAt) return this.deny(res, 401, 'unknown or expired key');
      const workspaceId = decodeURIComponent(wsSnapshotUpload[1]);
      if (!isWorkspaceId(workspaceId)) return this.deny(res, 404, 'workspace not found', 'workspace_not_found');
      const leaseId = String(req.headers['x-workspace-lease-id'] ?? '').trim();
      if (!leaseId) return this.deny(res, 400, 'missing x-workspace-lease-id header');
      const limit = this.options.workspaceSnapshots.maxBytes ?? this.options.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES;
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > limit) {
        return void this.deny(res, 413, `workspace snapshot is larger than ${limit} bytes`, 'snapshot_too_large');
      }
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const part of req) {
        const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
        total += buf.byteLength;
        if (total > limit) {
          return void this.deny(res, 413, `workspace snapshot is larger than ${limit} bytes`, 'snapshot_too_large');
        }
        chunks.push(buf);
      }
      try {
        const ref = await this.options.workspaceSnapshots.save({
          runId: holder.runId,
          workspaceId,
          leaseId,
          data: Buffer.concat(chunks, total),
        });
        res.writeHead(201, { 'content-type': 'application/json' });
        return void res.end(JSON.stringify(ref));
      } catch (error) {
        if (isWorkspaceError(error)) {
          const status =
            error.code === 'snapshot_too_large'
              ? 413
              : error.code === 'workspace_not_found'
                ? 404
                : error.code === 'workspace_expired' || error.code === 'workspace_destroyed'
                  ? 410
                  : error.code === 'workspace_repo_denied'
                    ? 403
                    : 409;
          return this.deny(res, status, error.message, error.code);
        }
        return this.deny(res, 400, (error as Error).message);
      }
    }
    const wsSnapshotDownload =
      req.method === 'GET' ? /^\/workspaces\/([^/]+)\/snapshots\/latest$/.exec(req.url?.split('?')[0] ?? '') : null;
    if (wsSnapshotDownload && this.options.workspaceSnapshots) {
      const holder = await this.runFromBearer(req);
      if (!holder || holder.revoked || this.now() > holder.expiresAt) return this.deny(res, 401, 'unknown or expired key');
      const workspaceId = decodeURIComponent(wsSnapshotDownload[1]);
      if (!isWorkspaceId(workspaceId)) return this.deny(res, 404, 'workspace not found', 'workspace_not_found');
      try {
        const data = await this.options.workspaceSnapshots.readLatest({
          runId: holder.runId,
          workspaceId,
        });
        if (!data) return this.deny(res, 404, 'workspace snapshot not found');
        res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': data.byteLength });
        return void res.end(data);
      } catch (error) {
        if (isWorkspaceError(error)) {
          const status =
            error.code === 'workspace_not_found'
              ? 404
              : error.code === 'workspace_expired' || error.code === 'workspace_destroyed'
                ? 410
                : 403;
          return this.deny(res, status, error.message, error.code);
        }
        return this.deny(res, 500, (error as Error).message);
      }
    }
    if (req.method === 'POST' && req.url === '/patches' && this.options.savePatch) {
      const holder = await this.runFromBearer(req);
      if (!holder || holder.revoked || this.now() > holder.expiresAt) return this.deny(res, 401, 'unknown or expired key');
      const limit = this.options.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES;
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > limit) return void this.payloadTooLarge(res, limit);
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const part of req) {
        const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
        total += buf.byteLength;
        if (total > limit) return void this.payloadTooLarge(res, limit);
        chunks.push(buf);
      }
      try {
        const ref = await this.options.savePatch(Buffer.concat(chunks, total));
        res.writeHead(201, { 'content-type': 'application/json' });
        return void res.end(JSON.stringify(ref));
      } catch (error) {
        return this.deny(res, 400, (error as Error).message);
      }
    }
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      return this.deny(res, 404, 'only chat completions');
    }
    const run = await this.runFromBearer(req);
    if (!run) return this.deny(res, 401, 'unknown key');
    if (run.revoked || this.now() > run.expiresAt) return this.deny(res, 401, 'key expired or revoked');
    if (run.used >= run.maxTokens) {
      return this.deny(res, 403, `token limit of ${run.maxTokens} reached for this run`, 'token_limit_reached');
    }

    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw || '{}');
    body.model = this.options.model;
    // Keep one answer from using the rest of the budget.
    body.max_tokens = Math.min(Number(body.max_tokens) || 8192, Math.max(256, run.maxTokens - run.used));
    if (body.stream) body.stream_options = { ...body.stream_options, include_usage: true };
    const bodyJson = JSON.stringify(body);

    const token = await this.auth.getToken();
    let upstream = await this.postChatCompletions(bodyJson, token);
    if (upstream.status === 401 && this.auth.supportsRefresh) {
      await upstream.body?.cancel().catch(() => undefined);
      this.auth.invalidate(token);
      const refreshedToken = await this.auth.getToken();
      upstream = await this.postChatCompletions(bodyJson, refreshedToken);
    }

    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
    let tail = '';
    const decoder = new TextDecoder();
    if (upstream.body) {
      for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
        res.write(chunk);
        tail = (tail + decoder.decode(chunk, { stream: true })).slice(-4000);
      }
    }
    res.end();
    const tokens = usageOf(tail);
    if (tokens > 0) {
      await this.runKeys.addUsage(run.runId, tokens);
    }
  }
}

function isMcpPath(url: string | undefined): boolean {
  const path = (url ?? '').split('?')[0];
  return path === '/mcp' || path === '/mcp/';
}

/** total_tokens from the last JSON body or the last SSE chunk that has usage. */
export function usageOf(tail: string): number {
  const matches = [...tail.matchAll(/"total_tokens"\s*:\s*(\d+)/g)];
  return matches.length ? Number(matches[matches.length - 1][1]) : 0;
}
