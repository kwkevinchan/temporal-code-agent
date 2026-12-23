import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { VerifyInput, VerifyResult, VerifyStepResult } from '@temporal-code-agent/core/config';
import { truncateHeadTail } from '@temporal-code-agent/core/truncate';
import { runProc } from './proc';

const DEFAULT_VERIFY_TIMEOUT_SECONDS = 10 * 60;
const DEFAULT_MAX_OUTPUT_CHARS = 3000;
const MAX_STEP_BUFFER_CHARS = 16_000;
const CONFIG_FILE = '.code-agent.json';

type RepoVerifyConfig = {
  verify?: unknown;
  cwd?: unknown;
};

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

async function readOptionalJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function readRepoVerifyConfig(worktreePath: string): Promise<{ commands?: string[]; cwd?: string }> {
  const parsed = (await readOptionalJson(join(worktreePath, CONFIG_FILE))) as RepoVerifyConfig | undefined;
  if (parsed === undefined) return {};
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`${CONFIG_FILE} must contain a JSON object`);
  }
  let commands: string[] | undefined;
  if (parsed.verify !== undefined) {
    if (!Array.isArray(parsed.verify) || parsed.verify.some(item => typeof item !== 'string' || item.trim() === '')) {
      throw new Error(`${CONFIG_FILE}: "verify" must be an array of non-empty strings`);
    }
    commands = parsed.verify.map(item => item.trim());
  }
  const cwd = parsed.cwd;
  if (cwd !== undefined && (typeof cwd !== 'string' || cwd.trim() === '')) {
    throw new Error(`${CONFIG_FILE}: "cwd" must be a non-empty string`);
  }
  return { commands, cwd: typeof cwd === 'string' ? cwd.trim() : undefined };
}

async function detectDefaultNodeCommands(cwd: string): Promise<string[]> {
  const pkg = (await readOptionalJson(join(cwd, 'package.json'))) as { scripts?: Record<string, string> } | undefined;
  if (pkg === undefined) return [];
  const scripts = pkg.scripts ?? {};
  const commands: string[] = [];
  const exists = (name: string) => stat(join(cwd, name)).then(() => true, () => false);
  // Only auto-install when package-lock.json is present; never run `npm install`
  // which would generate an unwanted lockfile or fail on yarn/pnpm workspaces.
  if ((await exists('package-lock.json')) && !(await exists('node_modules'))) {
    commands.push('npm ci --no-audit --no-fund');
  }
  if (typeof scripts.typecheck === 'string' && scripts.typecheck.trim()) {
    commands.push('npm run typecheck');
  } else if (typeof scripts.build === 'string' && scripts.build.trim()) {
    commands.push('npm run build');
  }
  if (typeof scripts.test === 'string' && scripts.test.trim() && !scripts.test.includes('no test specified')) {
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
  return { cwd, commands: await detectDefaultNodeCommands(cwd) };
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
    const result = await runProc({
      command: 'sh',
      // Not a login shell: /etc/profile and ~/.profile can replace PATH, and then
      // the commands do not find the tools that the agent used in the same image.
      args: ['-c', command],
      cwd,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? '/tmp',
        CI: '1',
      },
      timeoutMs: remainingMs,
      signal: options.signal,
      maxStdout: MAX_STEP_BUFFER_CHARS,
      mergeStderr: true,
    });
    const exitCode = result.code ?? (result.signal ? 128 : 1);
    const suffix = result.timedOut ? `\n[command timed out after ${Math.round(remainingMs / 1000)}s]` : '';
    const truncated = truncateHeadTail(`${result.stdout.trim()}${suffix}`.trim(), maxOutputChars);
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
