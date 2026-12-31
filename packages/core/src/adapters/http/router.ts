import type { IncomingMessage, ServerResponse } from 'node:http';
import { isWorkspaceError } from '../../domain/workspace/types';

/** A refusal the server sends as `{ error: { code?, message } }`. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export type RouteRequest = {
  req: IncomingMessage;
  res: ServerResponse;
  /** Capture groups of the route's path pattern, not URL-decoded. */
  params: string[];
  query: URLSearchParams;
};

export type Route = {
  method: 'GET' | 'POST' | 'any';
  path: RegExp;
  handle(request: RouteRequest): Promise<void> | void;
};

/** Runs the first route that matches the method and the path without its query string. */
export async function dispatch(routes: readonly Route[], req: IncomingMessage, res: ServerResponse): Promise<void> {
  const [path, query] = (req.url ?? '').split('?');
  try {
    for (const route of routes) {
      const match = route.method === 'any' || route.method === req.method ? route.path.exec(path) : null;
      if (match) return await route.handle({ req, res, params: match.slice(1), query: new URLSearchParams(query) });
    }
    throw new HttpError(404, 'only chat completions');
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    const { code, message } = error;
    res.writeHead(error.status, { 'content-type': 'application/json', ...error.headers });
    res.end(JSON.stringify({ error: { ...(code !== undefined ? { code } : {}), message } }));
  }
}

export function sendJson(res: ServerResponse, status: number, value: unknown): void {
  sendBytes(res, status, 'application/json', Buffer.from(JSON.stringify(value)));
}

export function sendBytes(res: ServerResponse, status: number, contentType: string, data: Buffer): void {
  res.writeHead(status, { 'content-type': contentType, 'content-length': data.length });
  res.end(data);
}

/** Reads the whole body, or throws `tooLarge` as soon as it exceeds `limit` bytes. */
export async function readBodyWithLimit(req: IncomingMessage, limit: number, tooLarge: Error): Promise<Buffer> {
  if (Number(req.headers['content-length']) > limit) throw tooLarge;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const part of req) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    total += chunk.length;
    if (total > limit) throw tooLarge;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

const WORKSPACE_ERROR_STATUS: Record<string, number> = {
  snapshot_too_large: 413,
  workspace_not_found: 404,
  workspace_expired: 410,
  workspace_destroyed: 410,
  workspace_repo_denied: 403,
  workspace_source_mismatch: 409,
};

/** Runs `fn`. A workspace error keeps its own status and code; any other failure is sent with `status`. */
export async function withErrorStatus<T>(status: number, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (isWorkspaceError(error)) {
      throw new HttpError(WORKSPACE_ERROR_STATUS[error.code] ?? 409, error.message, error.code);
    }
    throw new HttpError(status, error instanceof Error ? error.message : String(error));
  }
}
