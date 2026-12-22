import { ApplicationFailure } from '@temporalio/activity';
import { spawn } from 'node:child_process';

const RELEASE_TIMEOUT_MS = 2_000;

function lockAborted(): ApplicationFailure {
  return ApplicationFailure.retryable('aborted while waiting for workspace lock', 'SandboxShutdown');
}

/**
 * Runs `fn` while holding an flock; others with the same file queue up.
 * When `signal` aborts while waiting to acquire the lock, kills the `flock`
 * waiter immediately and rejects without leaking a lock holder.
 */
export async function withLock<T>(file: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw lockAborted();
  // `flock FILE sh -c 'echo held; read'` holds the lock until we close its stdin.
  const holder = spawn('flock', [file, 'sh', '-c', 'echo held; read _'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let onAbort = () => {};
  try {
    await new Promise<void>((resolve, reject) => {
      onAbort = () => reject(lockAborted());
      holder.once('error', reject);
      holder.once('exit', code => reject(new Error(`flock exited ${code}`)));
      holder.stdout.once('data', () => resolve());
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  } catch (error) {
    holder.kill('SIGTERM');
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  try {
    return await fn();
  } finally {
    const exited = new Promise<void>(resolve => {
      if (holder.exitCode !== null || holder.killed) resolve();
      else holder.once('exit', () => resolve());
    });
    holder.stdin.end('\n');
    const killTimer = setTimeout(() => {
      if (holder.exitCode === null) holder.kill('SIGTERM');
    }, RELEASE_TIMEOUT_MS);
    killTimer.unref();
    await exited;
    clearTimeout(killTimer);
  }
}
