import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { VerifyInput, VerifyResult, VerifyStepResult } from '@temporal-code-agent/core/config';
import { truncateHeadTail } from '@temporal-code-agent/core/truncate';

const DEFAULT_VERIFY_TIMEOUT_SECONDS = 10 * 60;
const DEFAULT_MAX_OUTPUT_CHARS = 3000;
const MAX_STEP_BUFFER_CHARS = 16_000;
const CONFIG_FILE = '.code-agent.json';

type RepoVerifyConfig = {
  verify?: unknown;
  cwd?: unknown;
};

/**
 * Keeps both the head (40%) and tail (60%) of long command output so workflow
 * history stays bounded while preserving both the initial error and final summary.
 */
export function truncateVerifyOutput(text: string, maxChars: number): string {
  return truncateHeadTail(text, maxChars);
}

export function resolveVerifyCwd(worktreePath: string, relativeCwd?: string): string {
  if (!relativeCwd) return worktreePath;
  if (isAbsolute(relativeCwd)) {
    throw new Error(`verify cwd must be relative to the repository root: ${relativeCwd}`);
  }
  const base = resolve(worktreePath);
  const target = resolve(base, relativeCwd);
  const rel = relative(base, target);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`verify cwd escapes repository root: ${relativeCwd}`);
  }
  return target;
}

async function readRepoVerifyConfig(worktreePath: string): Promise<{ commands?: string[]; cwd?: string }> {
  const file = join(worktreePath, CONFIG_FILE);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const parsed = JSON.parse(raw) as RepoVerifyConfig;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`${CONFIG_FILE} must contain a JSON object`);
  }
  let commands: string[] | undefined;
  if (parsed.verify !== undefined) {
    if (!Array.isArray(parsed.verify) || !parsed.verify.every(c => typeof c === 'string' && c.trim().length > 0)) {
      throw new Error(`${CONFIG_FILE}: "verify" must be an array of non-empty strings`);
    }
    commands = parsed.verify.map(c => c.trim());
  }
  let cwd: string | undefined;
  if (parsed.cwd !== undefined) {
    if (typeof parsed.cwd !== 'string' || !parsed.cwd.trim()) {
      throw new Error(`${CONFIG_FILE}: "cwd" must be a non-empty string`);
    }
    cwd = parsed.cwd.trim();
  }
  return { commands, cwd };
}

async function detectDefaultNodeCommands(cwd: string): Promise<string[]> {
  const pkgPath = join(cwd, 'package.json');
  let raw: string;
  try {
    raw = await readFile(pkgPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const pkg = JSON.parse(raw) as { scripts?: Record<string, string> };
  const scripts = pkg.scripts ?? {};
  const commands: string[] = [];

  const hasLock = await stat(join(cwd, 'package-lock.json')).then(() => true, () => false);
  const hasNodeModules = await stat(join(cwd, 'node_modules')).then(() => true, () => false);
  // Only auto-install when package-lock.json is present; never run `npm install`
  // which would generate an unwanted lockfile or fail on yarn/pnpm workspaces.
  if (hasLock && !hasNodeModules) {
    commands.push('npm ci --no-audit --no-fund');
  }

  if (typeof scripts.typecheck === 'string' && scripts.typecheck.trim()) {
    commands.push('npm run typecheck');
  } else if (typeof scripts.build === 'string' && scripts.build.trim()) {
    commands.push('npm run build');
  }

  if (
    typeof scripts.test === 'string' &&
    scripts.test.trim() &&
    !scripts.test.includes('no test specified')
  ) {
    commands.push('npm test');
  }
  return commands;
}

/**
 * Resolves verify commands in priority order:
 * 1. Explicit task parameter (`input.commands`)
 * 2. Repository config file (`.code-agent.json` `{ verify, cwd }`)
 * 3. Root `package.json` auto-detection (`npm ci`/install + `typecheck`/`build` + `test`)
 * 4. Empty list (verify skipped cleanly when no commands are configured or detected)
 */
export async function resolveVerifyPlan(
  worktreePath: string,
  inputCommands?: string[],
  inputCwd?: string,
): Promise<{ cwd: string; commands: string[] }> {
  const repoConfig = await readRepoVerifyConfig(worktreePath);
  const cwd = resolveVerifyCwd(worktreePath, inputCwd ?? repoConfig.cwd);
  if (inputCommands && inputCommands.length > 0) {
    return { cwd, commands: inputCommands };
  }
  if (repoConfig.commands && repoConfig.commands.length > 0) {
    return { cwd, commands: repoConfig.commands };
  }
  const detected = await detectDefaultNodeCommands(cwd);
  return { cwd, commands: detected };
}

function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ exitCode: number; output: string }> {
  if (signal?.aborted) {
    return Promise.resolve({ exitCode: 128, output: '' });
  }
  return new Promise((resolvePromise, reject) => {
    const child = spawn('sh', ['-lc', command], {
      cwd,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? '/tmp',
        CI: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let head = '';
    let tail = '';
    let truncated = false;
    const half = Math.floor(MAX_STEP_BUFFER_CHARS / 2);
    const append = (chunk: Buffer | string) => {
      const text = String(chunk);
      if (!truncated) {
        head += text;
        if (head.length > MAX_STEP_BUFFER_CHARS) {
          truncated = true;
          tail = head.slice(-half);
          head = head.slice(0, half);
        }
      } else {
        tail = (tail + text).slice(-half);
      }
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);

    let timedOut = false;
    const stop = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Process already exited.
        }
      }
    };
    const onTimeout = () => {
      timedOut = true;
      stop();
    };
    const timer = setTimeout(onTimeout, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });

    child.on('error', err => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      reject(err);
    });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      const raw = (truncated ? `${head}\n${tail}` : head).trim();
      const suffix = timedOut ? `\n[command timed out after ${Math.round(timeoutMs / 1000)}s]` : '';
      resolvePromise({
        exitCode: code ?? (sig ? 128 : 1),
        output: `${raw}${suffix}`.trim(),
      });
    });
  });
}

export async function runVerify(
  input: VerifyInput,
  options: { signal?: AbortSignal } = {},
): Promise<VerifyResult> {
  const maxOutputChars = input.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const maxSeconds = input.maxSeconds ?? DEFAULT_VERIFY_TIMEOUT_SECONDS;
  const { cwd, commands } = await resolveVerifyPlan(input.path, input.commands, input.cwd);
  if (commands.length === 0) {
    return { passed: true, skipped: true, steps: [] };
  }

  const steps: VerifyStepResult[] = [];
  const deadline = Date.now() + maxSeconds * 1000;
  for (const command of commands) {
    if (options.signal?.aborted) {
      return {
        passed: false,
        steps,
        failedCommand: command,
        errorOutput: '(aborted)',
      };
    }
    const remainingMs = Math.max(1000, deadline - Date.now());
    const { exitCode, output } = await runShellCommand(command, cwd, remainingMs, options.signal);
    const truncated = truncateVerifyOutput(output, maxOutputChars);
    const step: VerifyStepResult = {
      command,
      ok: exitCode === 0,
      exitCode,
      output: truncated,
    };
    steps.push(step);
    if (!step.ok) {
      return {
        passed: false,
        steps,
        failedCommand: command,
        errorOutput: truncated || `(exit code ${exitCode}, no output)`,
      };
    }
  }
  return { passed: true, steps };
}
