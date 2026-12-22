import { spawn } from 'node:child_process';
import { mkdtempSync, openSync, closeSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type ProcResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** True when the abort signal was set by the time the process closed. */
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
  /**
   * Collect stdout in a temporary file instead of a pipe. Use this for a command
   * that exits before a full pipe is drained, because its last output is lost.
   * `maxStdout` and `mergeStderr` do not apply to the file.
   */
  stdoutViaFile?: boolean;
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

/** A temporary file that a child process writes its stdout to. */
function openStdoutFile() {
  const dir = mkdtempSync(join(tmpdir(), 'proc-stdout-'));
  const path = join(dir, 'stdout');
  const fd = openSync(path, 'w', 0o600);
  return {
    fd,
    read: () => readFileSync(path, 'utf8'),
    remove: () => {
      closeSync(fd);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Spawn `command` as its own process-group leader. A timeout or abort sends
 * SIGKILL to the group, so grandchildren die with the child. Stdout and stderr
 * keep a head and a tail when a cap is set.
 */
export function runProc(options: ProcOptions): Promise<ProcResult> {
  const stdout = headTail(options.maxStdout);
  const stderr = headTail(options.maxStderr);
  const file = options.stdoutViaFile ? openStdoutFile() : undefined;
  const finished = new Promise<ProcResult>((resolve, reject) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', file ? file.fd : 'pipe', 'pipe'],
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
        // Child already exited.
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
  if (!file) return finished;
  return finished.then(result => ({ ...result, stdout: file.read() })).finally(file.remove);
}
