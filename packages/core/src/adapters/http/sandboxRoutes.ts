import type { IncomingMessage } from 'node:http';
import { isRecord } from '../../domain/shared/record';
import type { SandboxOutcome } from '../../domain/shared/sandboxDispatch';
import type { SandboxDispatcher } from '../sandbox-dispatch/sandboxDispatcher';
import { HttpError, readBodyWithLimit, sendJson, type Route, type RouteRequest } from './router';

/** Above the Temporal payload limit, so Temporal is the one that refuses a large result. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** Open polls of one shard on one replica. A sandbox runs 2 task slots. */
const MAX_POLLS_PER_SHARD = 8;

/** `POST /sandbox/<shard>/{poll,heartbeat,result}`, each with the token of that shard. */
export function sandboxRoutes(dispatcher: SandboxDispatcher): Route[] {
  const openPolls = new Map<number, number>();
  const route = (name: string, handle: (shard: number, request: RouteRequest) => Promise<void>): Route => ({
    method: 'POST',
    path: new RegExp(`^/sandbox/([^/]+)/${name}$`),
    handle: request => handle(authorize(dispatcher, request), request),
  });

  return [
    route('poll', async (shard, { res }) => {
      if (dispatcher.closed) {
        throw new HttpError(503, 'orchestrator is shutting down', undefined, { connection: 'close' });
      }
      const open = openPolls.get(shard) ?? 0;
      if (open >= MAX_POLLS_PER_SHARD) throw new HttpError(429, 'too many open polls for this shard');
      openPolls.set(shard, open + 1);
      const left = new AbortController();
      res.once('close', () => left.abort());
      let task;
      try {
        task = await dispatcher.poll(shard, left.signal);
      } finally {
        openPolls.set(shard, openPolls.get(shard)! - 1);
      }
      if (!task) {
        res.writeHead(204).end();
      } else if (res.destroyed) {
        // The sandbox left while Temporal answered. Let the workflow pick another shard at once.
        const taskToken = dispatcher.openHandle(shard, task.handle)!;
        await dispatcher.finish(shard, taskToken, {
          failed: { message: 'sandbox left before it took the task', type: 'SandboxShutdown' },
        });
      } else {
        sendJson(res, 200, task);
      }
    }),
    route('heartbeat', async (shard, { req, res }) => {
      const body = await readJson(req);
      const taskToken = taskTokenOf(dispatcher, shard, body);
      sendJson(res, 200, await dispatcher.heartbeat(shard, taskToken, body.details));
    }),
    route('result', async (shard, { req, res }) => {
      const body = await readJson(req);
      const taskToken = taskTokenOf(dispatcher, shard, body);
      const known = await dispatcher.finish(shard, taskToken, outcomeOf(body));
      if (!known) throw new HttpError(410, 'the task is no longer open');
      sendJson(res, 200, {});
    }),
  ];
}

function authorize(dispatcher: SandboxDispatcher, { req, params }: RouteRequest): number {
  const shard = dispatcher.parseShard(params[0]);
  if (shard === undefined) throw new HttpError(404, 'unknown sandbox shard');
  const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
  if (!token) throw new HttpError(401, 'missing sandbox token');
  if (!dispatcher.tokenMatches(shard, token)) throw new HttpError(403, 'wrong sandbox token');
  return shard;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const tooLarge = new HttpError(413, 'sandbox message is too large', undefined, { connection: 'close' });
  const raw = await readBodyWithLimit(req, MAX_BODY_BYTES, tooLarge);
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    body = undefined;
  }
  if (!isRecord(body)) throw new HttpError(400, 'invalid json body');
  return body;
}

function taskTokenOf(dispatcher: SandboxDispatcher, shard: number, body: Record<string, unknown>): Buffer {
  const taskToken = typeof body.handle === 'string' ? dispatcher.openHandle(shard, body.handle) : undefined;
  if (!taskToken) throw new HttpError(403, 'unknown task handle');
  return taskToken;
}

function outcomeOf({ completed, failed, cancelled }: Record<string, unknown>): SandboxOutcome {
  if (isRecord(completed)) return { completed: { value: completed.value } };
  if (isRecord(failed) && typeof failed.message === 'string') {
    return {
      failed: {
        message: failed.message,
        ...(typeof failed.type === 'string' ? { type: failed.type } : {}),
        ...(typeof failed.stack === 'string' ? { stack: failed.stack } : {}),
        nonRetryable: failed.nonRetryable === true,
      },
    };
  }
  if (cancelled === true) return { cancelled: true };
  throw new HttpError(400, 'result needs completed, failed or cancelled');
}
