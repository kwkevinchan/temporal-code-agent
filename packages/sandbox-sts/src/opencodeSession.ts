import { randomBytes } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runProc, type ProcOptions, type ProcResult } from './proc';

const SESSION_EXPORT_TIMEOUT_MS = 60_000;
const SESSION_IMPORT_TIMEOUT_MS = 60_000;
const MAX_STDERR_CHARS = 8_000;

export type OpenCodeSessionOptions = {
  /** Working directory for invoking `opencode` (optional; session DB lives under XDG_DATA_HOME). */
  cwd?: string;
  /** Optional custom environment variables (defaults to standard HOME/XDG pass-through). */
  env?: NodeJS.ProcessEnv;
  /** Optional timeout override in ms. */
  timeoutMs?: number;
  /** Optional abort signal. */
  signal?: AbortSignal;
  /** Injectable process runner for unit testing. */
  execProc?: (options: ProcOptions) => Promise<ProcResult>;
};

/** Standard PATH/HOME/XDG pass-through for every `opencode` process. */
export function openCodeEnv(): NodeJS.ProcessEnv {
  const home = process.env.HOME ?? '/tmp';
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? `${home}/.config`,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME ?? `${home}/.local/share`,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? `${home}/.cache`,
    OPENCODE_DISABLE_AUTOUPDATE: '1',
  };
}

/**
 * Exports an OpenCode session as JSON via `opencode export <sessionId>`.
 * Exporting JSON avoids copying raw SQLite databases or hardcoded pod-path
 * git alternates across pods. The output goes through a file: OpenCode exits
 * before a pipe is drained, which cuts large sessions short with exit code 0.
 */
export async function exportOpenCodeSession(
  sessionId: string,
  options: OpenCodeSessionOptions = {},
): Promise<string> {
  const id = sessionId.trim();
  if (!id) throw new Error('sessionId is required to export an OpenCode session');
  const execProc = options.execProc ?? runProc;
  const proc = await execProc({
    command: 'opencode',
    args: ['export', id],
    cwd: options.cwd,
    env: options.env ?? openCodeEnv(),
    timeoutMs: options.timeoutMs ?? SESSION_EXPORT_TIMEOUT_MS,
    signal: options.signal,
    maxStderr: MAX_STDERR_CHARS,
    stdoutViaFile: true,
  });
  if (proc.code !== 0) {
    throw new Error(`opencode export failed (${proc.code}): ${proc.stderr.trim().slice(-500)}`);
  }
  const json = proc.stdout.trim();
  if (!json) {
    throw new Error(`opencode export returned empty output for session ${id}`);
  }
  // Validate JSON before storing in a snapshot.
  JSON.parse(json);
  return json;
}

/**
 * Imports a previously exported OpenCode session JSON via
 * `opencode import <tmpFile>`, enabling cross-pod / cross-path
 * resumption using `opencode run -s <sessionId>` (never `--continue`).
 */
export async function importOpenCodeSession(
  exportJson: string,
  options: OpenCodeSessionOptions = {},
): Promise<string> {
  const trimmed = exportJson.trim();
  if (!trimmed) throw new Error('exportJson must not be empty');
  const parsed = JSON.parse(trimmed) as { id?: unknown; info?: { id?: unknown } };
  const fallbackId =
    (typeof parsed?.info?.id === 'string' && parsed.info.id.trim()) ||
    (typeof parsed?.id === 'string' && parsed.id.trim()) ||
    undefined;

  const tmpFile = join(tmpdir(), `opencode-session-${randomBytes(8).toString('hex')}.json`);
  await writeFile(tmpFile, trimmed, { mode: 0o600 });
  const execProc = options.execProc ?? runProc;
  try {
    const proc = await execProc({
      command: 'opencode',
      args: ['import', tmpFile],
      cwd: options.cwd,
      env: options.env ?? openCodeEnv(),
      timeoutMs: options.timeoutMs ?? SESSION_IMPORT_TIMEOUT_MS,
      signal: options.signal,
      maxStderr: MAX_STDERR_CHARS,
    });
    if (proc.code !== 0) {
      throw new Error(`opencode import failed (${proc.code}): ${proc.stderr.trim().slice(-500)}`);
    }
    const combined = `${proc.stdout}\n${proc.stderr}`;
    const match = /Imported session:\s*(\S+)/i.exec(combined);
    const importedId = match?.[1]?.trim() || fallbackId;
    if (!importedId) {
      throw new Error('opencode import succeeded but session id could not be determined');
    }
    return importedId;
  } finally {
    await rm(tmpFile, { force: true }).catch(() => {});
  }
}
