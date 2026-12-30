import { CancelledFailure, ensureApplicationFailure } from '@temporalio/common';
import { setTimeout as delay } from 'node:timers/promises';
import type { SandboxActivityName, SandboxOutcome, SandboxTask } from '@temporal-code-agent/core/config';
import type { ActivityContextLike } from './activities';
import { DispatchError, type DispatchClient } from './dispatchClient';

export type TaskActivities = Record<SandboxActivityName, (input: never) => Promise<unknown>>;

export type TaskLoopOptions = {
  client: DispatchClient;
  /** Builds the activities of one task around its heartbeat and cancellation. */
  activitiesFor: (context: ActivityContextLike) => TaskActivities;
  /** Aborting stops the polls, ends the running tasks and resolves the loop. */
  signal: AbortSignal;
  /** Tasks that run at the same time. */
  slots: number;
  /** First wait after a failed request. It doubles up to 30 times this value. */
  retryMs?: number;
};

/** Attempts to report one result. With the default wait they span about two minutes. */
const REPORT_ATTEMPTS = 9;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Takes the tasks of one shard from the orchestrator and runs them until `signal` aborts. */
export async function runTaskLoop(options: TaskLoopOptions): Promise<void> {
  const { client, signal, slots, retryMs = 1000 } = options;
  let lastPollError = '';

  async function slot(): Promise<void> {
    let wait = retryMs;
    while (!signal.aborted) {
      let task: SandboxTask | undefined;
      try {
        task = await client.poll(signal);
        wait = retryMs;
        lastPollError = '';
      } catch (error) {
        if (signal.aborted) return;
        // Log each distinct failure once, not on every retry.
        if (message(error) !== lastPollError) console.error('task poll failed', message(error));
        lastPollError = message(error);
        await delay(wait, undefined, { signal }).catch(() => {});
        // Short, so that a returning orchestrator finds the shard again soon.
        wait = Math.min(wait * 2, retryMs * 5);
        continue;
      }
      if (task) await execute(task);
    }
  }

  async function execute(task: SandboxTask): Promise<void> {
    const abort = new AbortController();
    const stop = () => abort.abort(new CancelledFailure('WORKER_SHUTDOWN'));
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });

    let cancelled = false;
    const context: ActivityContextLike = {
      cancellationSignal: abort.signal,
      heartbeat: details => {
        client.heartbeat(task.handle, details).then(
          reply => {
            if (!reply.abort) return;
            cancelled ||= reply.cancelled;
            abort.abort(new CancelledFailure(reply.cancelled ? 'CANCELLED' : 'NOT_FOUND'));
          },
          error => console.error('task heartbeat failed', message(error)),
        );
      },
    };

    let outcome: SandboxOutcome;
    try {
      const run = options.activitiesFor(context)[task.activity];
      outcome = { completed: { value: await run(task.input as never) } };
    } catch (error) {
      const stopped = error instanceof CancelledFailure || (error as Error | undefined)?.name === 'AbortError';
      if (cancelled && stopped) {
        outcome = { cancelled: true };
      } else {
        const failure = ensureApplicationFailure(error);
        outcome = {
          failed: {
            message: failure.message,
            ...(failure.type ? { type: failure.type } : {}),
            ...(failure.stack ? { stack: failure.stack } : {}),
            nonRetryable: failure.nonRetryable === true,
          },
        };
      }
    } finally {
      signal.removeEventListener('abort', stop);
    }
    await report(task, outcome);
  }

  async function report(task: SandboxTask, outcome: SandboxOutcome): Promise<void> {
    let wait = retryMs;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await client.report(task.handle, outcome);
        return;
      } catch (error) {
        const final = error instanceof DispatchError && error.final;
        // A stopping pod has little time left, so it tries only twice.
        if (final || attempt >= (signal.aborted ? 2 : REPORT_ATTEMPTS)) {
          console.error(`result of ${task.activity} not delivered`, message(error));
          return;
        }
      }
      await delay(wait);
      wait = Math.min(wait * 2, retryMs * 30);
    }
  }

  await Promise.all(Array.from({ length: slots }, slot));
}
