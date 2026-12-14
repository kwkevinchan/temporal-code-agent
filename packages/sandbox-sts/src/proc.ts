import { spawn } from 'node:child_process';

export type ProcResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** True when the abort signal fired, including when it was already aborted before spawn. */
  aborted: boolean;
};

export type ProcOptions = {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Head/tail cap. Omit to keep the whole stream. */
  maxStdout?: number;
  maxStderr?: number;
  /** Fold stderr into the stdout buffer, in arrival order, under `maxStdout`. */
  mergeStderr?: boolean;
};

/** Keeps the start and end of a stream once it grows past `max`. */
function headTail(max = Infinity) {
  let head = '';
  let tail = '';
  let cut = false;
  const half = Math.floor(max / 2);
  return {
    add(chunk: Buffer | string) {
      const text = String(chunk);
      if (!cut) {
        head += text;
        if (head.length > max) {
          cut = true;
          tail = head.slice(-half);
          head = head.slice(0, half);
        }
      } else {
        tail = (tail + text).slice(-half);
      }
    },
    text: () => (cut ? `${head}\n${tail}` : head),
  };
}

/**
 * Spawn `command` as its own process-group leader. A timeout or abort sends
 * SIGKILL to the group, so grandchildren die with the child. Stdout and stderr
 * keep a head and a tail when a cap is set.
 */
export function runProc(options: ProcOptions): Promise<ProcResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, aborted: true });
  }
  const stdout = headTail(options.maxStdout);
  const stderr = headTail(options.maxStderr);
  return new Promise((resolve, reject) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    child.stdout?.on('data', chunk => stdout.add(chunk));
    child.stderr?.on('data', chunk => (options.mergeStderr ? stdout : stderr).add(chunk));
    let timedOut = false;
    const kill = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    const onAbort = () => kill();
    options.signal?.addEventListener('abort', onAbort);
    const stop = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };
    child.on('error', error => {
      stop();
      reject(error);
    });
    child.on('close', (code, signal) => {
      stop();
      resolve({
        code,
        signal,
        stdout: stdout.text(),
        stderr: options.mergeStderr ? '' : stderr.text(),
        timedOut,
        aborted: options.signal?.aborted === true,
      });
    });
  });
}
