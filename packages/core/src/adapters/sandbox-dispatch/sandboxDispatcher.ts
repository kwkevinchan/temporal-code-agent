import { ApplicationFailure, defaultFailureConverter, defaultPayloadConverter } from '@temporalio/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { SANDBOX_QUEUE_PREFIX } from '../../domain/shared/constants';
import {
  SANDBOX_ACTIVITY_NAMES,
  type SandboxActivityName,
  type SandboxHeartbeatReply,
  type SandboxOutcome,
  type SandboxTask,
} from '../../domain/shared/sandboxDispatch';
import { parseSandboxAuthSecret, sandboxToken } from '../env-config/sandboxAuth';

const DEFAULT_MAX_SHARDS = 32;
/** Temporal answers an empty poll shortly before this deadline. */
const DEFAULT_POLL_MS = 30_000;
/** For a heartbeat or a result. Shorter than the request timeout of the sandbox. */
const RPC_DEADLINE_MS = 15_000;
const TASK_QUEUE_KIND_NORMAL = 1;
const GRPC_DEADLINE_EXCEEDED = 4;
const GRPC_NOT_FOUND = 5;

type Payload = ReturnType<typeof defaultPayloadConverter.toPayload>;
type ActivityTask = {
  taskToken?: Uint8Array | null;
  activityType?: { name?: string | null } | null;
  input?: { payloads?: Payload[] | null } | null;
};
type HeartbeatResponse = {
  cancelRequested?: boolean | null;
  activityPaused?: boolean | null;
  activityReset?: boolean | null;
};

/** The part of a `@temporalio/client` `Connection` that the dispatcher calls. */
export type DispatchConnection = {
  workflowService: {
    pollActivityTaskQueue(request: object): Promise<ActivityTask>;
    recordActivityTaskHeartbeat(request: object): Promise<HeartbeatResponse>;
    respondActivityTaskCompleted(request: object): Promise<unknown>;
    respondActivityTaskFailed(request: object): Promise<unknown>;
    respondActivityTaskCanceled(request: object): Promise<unknown>;
  };
  withAbortSignal<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T>;
  withDeadline<T>(deadline: number, fn: () => Promise<T>): Promise<T>;
};

export type SandboxDispatcherOptions = {
  connection: DispatchConnection;
  namespace: string;
  /** SANDBOX_AUTH_SECRET. Signs shard tokens and task handles. */
  secret: string;
  maxShards?: number;
  pollMs?: number;
};

function equals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

const grpcCode = (error: unknown) => (error as { code?: unknown } | undefined)?.code;

/**
 * Takes the activity tasks of the `agent-sandbox-<shard>` queues for the sandboxes, so that a
 * sandbox needs no connection to Temporal. It asks Temporal for a task only while the sandbox of
 * that shard waits for one. It keeps no task state, so any orchestrator replica can serve any request.
 */
export class SandboxDispatcher {
  private readonly secret: string;
  private readonly closing = new AbortController();

  constructor(private readonly options: SandboxDispatcherOptions) {
    this.secret = parseSandboxAuthSecret(options.secret);
  }

  get closed(): boolean {
    return this.closing.signal.aborted;
  }

  /** Ends the open polls and takes no new task. */
  close(): void {
    this.closing.abort();
  }

  parseShard(text: string): number | undefined {
    if (!/^(0|[1-9]\d{0,5})$/.test(text)) return undefined;
    const shard = Number(text);
    return shard < (this.options.maxShards ?? DEFAULT_MAX_SHARDS) ? shard : undefined;
  }

  tokenMatches(shard: number, token: string): boolean {
    return equals(token, sandboxToken(this.secret, shard));
  }

  /** The Temporal task token of a handle that this orchestrator gave to `shard`. */
  openHandle(shard: number, handle: string): Buffer | undefined {
    const [encoded, signature, extra] = handle.split('.');
    if (!encoded || !signature || extra !== undefined) return undefined;
    return equals(signature, this.sign(shard, encoded)) ? Buffer.from(encoded, 'base64url') : undefined;
  }

  /** Waits for one task of the shard. Undefined means none came, or the caller left. */
  async poll(shard: number, signal: AbortSignal): Promise<SandboxTask | undefined> {
    const { connection, namespace, pollMs = DEFAULT_POLL_MS } = this.options;
    const stop = AbortSignal.any([signal, this.closing.signal]);
    if (stop.aborted) return undefined;
    let task: ActivityTask;
    try {
      task = await connection.withAbortSignal(stop, () =>
        connection.withDeadline(Date.now() + pollMs, () =>
          connection.workflowService.pollActivityTaskQueue({
            namespace,
            taskQueue: { name: `${SANDBOX_QUEUE_PREFIX}${shard}`, kind: TASK_QUEUE_KIND_NORMAL },
            identity: identityOf(shard),
          }),
        ),
      );
    } catch (error) {
      if (stop.aborted || grpcCode(error) === GRPC_DEADLINE_EXCEEDED) return undefined;
      throw error;
    }
    if (!task.taskToken?.length) return undefined;

    const taskToken = Buffer.from(task.taskToken);
    const activity = task.activityType?.name as SandboxActivityName;
    if (!SANDBOX_ACTIVITY_NAMES.includes(activity)) {
      await this.finish(shard, taskToken, {
        failed: { message: `unknown sandbox activity: ${activity}`, nonRetryable: true },
      });
      return undefined;
    }
    const payload = task.input?.payloads?.[0];
    const encoded = taskToken.toString('base64url');
    return {
      handle: `${encoded}.${this.sign(shard, encoded)}`,
      activity,
      input: payload ? defaultPayloadConverter.fromPayload(payload) : undefined,
    };
  }

  async heartbeat(shard: number, taskToken: Buffer, details: unknown): Promise<SandboxHeartbeatReply> {
    const { connection, namespace } = this.options;
    try {
      const reply = await this.withRpcDeadline(() =>
        connection.workflowService.recordActivityTaskHeartbeat({
          namespace,
          taskToken,
          identity: identityOf(shard),
          ...(details === undefined ? {} : { details: { payloads: [defaultPayloadConverter.toPayload(details)] } }),
        }),
      );
      return {
        abort: Boolean(reply.cancelRequested || reply.activityPaused || reply.activityReset),
        cancelled: Boolean(reply.cancelRequested),
      };
    } catch (error) {
      // The activity timed out or its workflow ended.
      if (grpcCode(error) === GRPC_NOT_FOUND) return { abort: true, cancelled: false };
      throw error;
    }
  }

  /** Reports the end of a task. False means Temporal no longer waits for it. */
  async finish(shard: number, taskToken: Buffer, outcome: SandboxOutcome): Promise<boolean> {
    const { connection, namespace } = this.options;
    const { workflowService } = connection;
    const base = { namespace, taskToken, identity: identityOf(shard) };
    try {
      if ('completed' in outcome) {
        const result = { payloads: [defaultPayloadConverter.toPayload(outcome.completed.value)] };
        await this.withRpcDeadline(() => workflowService.respondActivityTaskCompleted({ ...base, result }));
      } else if ('failed' in outcome) {
        const { message, type, nonRetryable, stack } = outcome.failed;
        const failure = defaultFailureConverter.errorToFailure(
          ApplicationFailure.create({ message, type, nonRetryable }),
          defaultPayloadConverter,
        );
        if (stack) failure.stackTrace = stack;
        await this.withRpcDeadline(() => workflowService.respondActivityTaskFailed({ ...base, failure }));
      } else {
        await this.withRpcDeadline(() => workflowService.respondActivityTaskCanceled(base));
      }
      return true;
    } catch (error) {
      if (grpcCode(error) === GRPC_NOT_FOUND) return false;
      throw error;
    }
  }

  private withRpcDeadline<T>(call: () => Promise<T>): Promise<T> {
    return this.options.connection.withDeadline(Date.now() + RPC_DEADLINE_MS, call);
  }

  private sign(shard: number, encodedToken: string): string {
    return createHmac('sha256', this.secret).update(`task\n${shard}\n${encodedToken}`).digest('base64url');
  }
}

const identityOf = (shard: number) => `${SANDBOX_QUEUE_PREFIX}${shard}`;
