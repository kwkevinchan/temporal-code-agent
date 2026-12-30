import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { RunKeyRecord, RunKeyStore } from '../../domain/ledger/ports';
import { DEFAULT_MAX_PATCH_BYTES, type PatchRef } from '../../domain/shared/constants';
import { isRecord } from '../../domain/shared/record';
import { isWorkspaceId } from '../../domain/workspace/types';
import { DelegationStepRequestError, type DelegationAddStepHandler } from '../../usecases/delegation/addStep';
import { createStaticLlmAuthProvider, type LlmAuthProvider } from '../llm-client/llmAuth';
import type { McpGateway } from '../mcp/gateway';
import type { SandboxDispatcher } from '../sandbox-dispatch/sandboxDispatcher';
import { MemoryRunKeyStore } from '../store-memory/memoryStores';
import { forwardChatCompletion } from './llmProxyHandler';
import {
  dispatch,
  HttpError,
  readBodyWithLimit,
  sendBytes,
  sendJson,
  withErrorStatus,
  type Route,
  type RouteRequest,
} from './router';
import { sandboxRoutes } from './sandboxRoutes';

const MAX_DELEGATION_STEP_BYTES = 64 * 1024;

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
  /** Hands sandbox activity tasks to the sandboxes on `POST /sandbox/<shard>/...`. */
  sandboxDispatch?: SandboxDispatcher;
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
  private readonly routes: readonly Route[];
  private server?: Server;
  private readonly now: () => number;
  private readonly auth: LlmAuthProvider;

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
    this.routes = this.createRoutes();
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
      dispatch(this.routes, req, res).catch(error => {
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

  /** A route whose feature is not configured is left out, so its path answers 404. */
  private createRoutes(): Route[] {
    const { bundle, delegationAddStep, repoAccess, sandboxDispatch, savePatch, workspaceSnapshots } = this.options;
    const routes: Route[] = [
      { method: 'GET', path: /^\/health$/, handle: ({ res }) => void res.writeHead(200).end('ok') },
      { method: 'any', path: /^\/mcp\/?$/, handle: request => this.handleMcp(request) },
    ];
    if (sandboxDispatch) routes.push(...sandboxRoutes(sandboxDispatch));
    if (delegationAddStep) {
      routes.push({
        method: 'POST',
        path: /^\/delegation\/steps$/,
        handle: this.withRunKey((run, request) => this.addDelegationStep(delegationAddStep, run, request)),
      });
    }
    if (repoAccess) {
      routes.push({
        method: 'GET',
        path: /^\/repos$/,
        handle: this.withRunKey(async (run, { res }) =>
          sendJson(res, 200, { repos: await repoAccess.listRepos(run.runId) }),
        ),
      });
    }
    if (bundle) {
      routes.push({
        method: 'GET',
        path: /^\/bundle\/(.+)\/([^/]+)$/,
        handle: this.withRunKey((run, request) => this.sendBundle(bundle, run, request)),
      });
    }
    if (workspaceSnapshots) routes.push(...this.workspaceRoutes(workspaceSnapshots));
    if (savePatch) {
      const limit = this.options.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES;
      const tooLarge = new HttpError(413, `patch is larger than ${limit} bytes`, undefined, { connection: 'close' });
      routes.push({
        method: 'POST',
        path: /^\/patches$/,
        handle: this.withRunKey(async (_run, { req, res }) => {
          const data = await readBodyWithLimit(req, limit, tooLarge);
          sendJson(res, 201, await withErrorStatus(400, () => savePatch(data)));
        }),
      });
    }
    routes.push({ method: 'POST', path: /\/chat\/completions$/, handle: request => this.handleChat(request) });
    return routes;
  }

  private workspaceRoutes(snapshots: NonNullable<ProxyOptions['workspaceSnapshots']>): Route[] {
    const { heartbeat } = snapshots;
    const limit = snapshots.maxBytes ?? this.options.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES;
    const tooLarge = new HttpError(413, `workspace snapshot is larger than ${limit} bytes`, 'snapshot_too_large');
    const upload: Route = {
      method: 'POST',
      path: /^\/workspaces\/([^/]+)\/snapshots$/,
      handle: this.withRunKey(async ({ runId }, { req, res, params }) => {
        const workspaceId = workspaceIdFrom(params);
        const leaseId = leaseIdFrom(req);
        const data = await readBodyWithLimit(req, limit, tooLarge);
        sendJson(res, 201, await withErrorStatus(400, () => snapshots.save({ runId, workspaceId, leaseId, data })));
      }),
    };
    const download: Route = {
      method: 'GET',
      path: /^\/workspaces\/([^/]+)\/snapshots\/latest$/,
      handle: this.withRunKey(async ({ runId }, { res, params }) => {
        const workspaceId = workspaceIdFrom(params);
        const data = await withErrorStatus(500, () => snapshots.readLatest({ runId, workspaceId }));
        if (!data) throw new HttpError(404, 'workspace snapshot not found');
        sendBytes(res, 200, 'application/gzip', data);
      }),
    };
    if (!heartbeat) return [upload, download];
    const renew: Route = {
      method: 'POST',
      path: /^\/workspaces\/([^/]+)\/heartbeat$/,
      handle: this.withRunKey(async ({ runId }, { req, res, params }) => {
        const workspaceId = workspaceIdFrom(params);
        const leaseId = leaseIdFrom(req);
        sendJson(res, 200, await withErrorStatus(400, () => heartbeat({ runId, workspaceId, leaseId })));
      }),
    };
    return [upload, download, renew];
  }

  private runFromBearer(req: IncomingMessage): Promise<RunKeyRecord | undefined> {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    return this.runKeys.findByKey(token);
  }

  private isLive(run: RunKeyRecord): boolean {
    return !run.revoked && this.now() <= run.expiresAt;
  }

  private async liveRun(req: IncomingMessage): Promise<RunKeyRecord | undefined> {
    const run = await this.runFromBearer(req);
    return run && this.isLive(run) ? run : undefined;
  }

  /** Refuses the request with 401 unless it carries the key of a live run. */
  private withRunKey(handle: (run: RunKeyRecord, request: RouteRequest) => Promise<void>): Route['handle'] {
    return async request => {
      const run = await this.liveRun(request.req);
      if (!run) throw new HttpError(401, 'unknown or expired key');
      await handle(run, request);
    };
  }

  private async handleMcp({ req, res }: RouteRequest): Promise<void> {
    if (!this.options.mcp) throw new HttpError(404, 'mcp gateway is disabled');
    await this.options.mcp.handle(req, res, { authenticate: () => this.liveRun(req) });
  }

  private async addDelegationStep(
    addStep: DelegationAddStepHandler,
    run: RunKeyRecord,
    { req, res }: RouteRequest,
  ): Promise<void> {
    const tooLarge = new HttpError(413, 'delegation step payload too large');
    const body = await readBodyWithLimit(req, MAX_DELEGATION_STEP_BYTES, tooLarge);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString('utf8'));
    } catch {
      throw new HttpError(400, 'invalid json body');
    }
    const step = isRecord(parsed) && 'step' in parsed ? parsed.step : parsed;
    const result = await withErrorStatus(400, () =>
      addStep(run.runId, step).catch(error => {
        const refused = error instanceof DelegationStepRequestError;
        throw refused ? new HttpError(error.statusCode, error.message, error.code) : error;
      }),
    );
    sendJson(res, 200, result);
  }

  private async sendBundle(
    bundle: NonNullable<ProxyOptions['bundle']>,
    { runId }: RunKeyRecord,
    { res, params, query }: RouteRequest,
  ): Promise<void> {
    const { repoAccess, authorizeBundleBaseCommit } = this.options;
    const [repo, encodedBranch] = params;
    const branch = decodeURIComponent(encodedBranch);
    const baseCommit = query.get('baseCommit')?.trim();
    const denial = await repoAccess?.authorizeBundle(runId, repo, branch);
    if (denial) throw new HttpError(403, denial);
    if (baseCommit !== undefined) {
      const commitDenial =
        baseCommit && authorizeBundleBaseCommit
          ? await authorizeBundleBaseCommit(runId, repo, branch, baseCommit)
          : 'baseCommit is not authorized for this run';
      if (commitDenial) throw new HttpError(403, commitDenial);
    }
    const data = await withErrorStatus(403, () => bundle(repo, branch, baseCommit));
    sendBytes(res, 200, 'application/octet-stream', data);
    await repoAccess?.recordDownload?.(runId, repo, branch).catch(error => {
      console.error('bundle download audit failed', error instanceof Error ? error.message : error);
    });
  }

  private async handleChat({ req, res }: RouteRequest): Promise<void> {
    const run = await this.runFromBearer(req);
    if (!run) throw new HttpError(401, 'unknown key');
    if (!this.isLive(run)) throw new HttpError(401, 'key expired or revoked');
    await forwardChatCompletion(req, res, run, this.runKeys, {
      baseUrl: this.options.upstreamBaseUrl,
      model: this.options.model,
      auth: this.auth,
      fetchImpl: this.options.fetchImpl ?? fetch,
    });
  }
}

function workspaceIdFrom([encodedId]: string[]): string {
  const workspaceId = decodeURIComponent(encodedId);
  if (!isWorkspaceId(workspaceId)) throw new HttpError(404, 'workspace not found', 'workspace_not_found');
  return workspaceId;
}

function leaseIdFrom(req: IncomingMessage): string {
  const leaseId = String(req.headers['x-workspace-lease-id'] ?? '').trim();
  if (!leaseId) throw new HttpError(400, 'missing x-workspace-lease-id header');
  return leaseId;
}
