import { ApplicationFailure } from '@temporalio/activity';
import { spawn } from 'node:child_process';
import { truncateHeadTail } from '@temporal-code-agent/core/truncate';
import type { AgentRunInput, AgentRunResult, AgentRunner } from '@temporal-code-agent/core/agentRunner';
import { bashLog, parseOpenCode } from './opencode';

const MAX_STDERR_BUFFER_CHARS = 16_000;
const MAX_RAW_OUTPUT_CHARS = 4_000;

const PROMPTS = {
  researcher:
    'You are a read-only code researcher. Answer the question below by reading the repository in the current directory. ' +
    'You cannot and must not change files. Be concrete: name files and functions. ' +
    'Finish with a short answer of at most 1500 characters in the language of the question.\n\nQuestion:\n',
  coder:
    'You are a coder. Make the change described below in the repository in the current directory, by editing files. ' +
    'Keep the change small and focused; do not touch unrelated files, never touch .git or CI workflow files, and do not commit build output or node_modules. ' +
    'You may run shell commands in the repository directory to inspect or test your changes; the workflow will also run an automated verify step after you finish and send failures back for another round if needed. ' +
    'When finished, say in at most 800 characters what you changed, which commands you ran and whether each passed, in the language of the task.\n\nTask:\n',
} as const;

const TOOL_RULES = {
  edit: 'deny',
  bash: 'deny',
  webfetch: 'deny',
  websearch: 'deny',
  external_directory: 'deny',
  task: 'deny',
} as const;

/**
 * `AgentRunner` implementation backed by the `opencode` CLI.
 * Preserves the exact OpenCode configuration, prompts, permission rules,
 * process-group cancellation, and JSON output parsing.
 */
export class OpenCodeRunner implements AgentRunner {
  readonly name = 'opencode';

  async run(input: AgentRunInput): Promise<AgentRunResult> {
    if (input.signal?.aborted) {
      throw ApplicationFailure.retryable('sandbox worker shutting down', 'SandboxShutdown');
    }

    const writes = input.role === 'coder';
    const config = {
      $schema: 'https://opencode.ai/config.json',
      autoupdate: false,
      share: 'disabled',
      model: 'orchestrator/model',
      permission: writes ? { ...TOOL_RULES, edit: 'allow', bash: 'allow' } : TOOL_RULES,
      provider: {
        orchestrator: {
          npm: '@ai-sdk/openai-compatible',
          name: 'orchestrator proxy',
          options: { baseURL: input.llmBaseUrl, apiKey: '{env:LLM_RUN_KEY}' },
          models: { model: { name: 'model' } },
        },
      },
    };
    const home = process.env.HOME ?? '/tmp';
    const env = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? `${home}/.config`,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME ?? `${home}/.local/share`,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? `${home}/.cache`,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      LLM_RUN_KEY: input.runKey,
    };

    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        'opencode',
        [
          'run',
          '--format',
          'json',
          '--model',
          'orchestrator/model',
          '--dir',
          input.workdir,
          PROMPTS[input.role] + input.spec,
        ],
        { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
      );
      let out = '';
      let errHead = '';
      let errTail = '';
      let errTruncated = false;
      const halfStderr = Math.floor(MAX_STDERR_BUFFER_CHARS / 2);
      child.stdout.on('data', d => (out += d));
      child.stderr.on('data', d => {
        const chunk = String(d);
        if (!errTruncated) {
          errHead += chunk;
          if (errHead.length > MAX_STDERR_BUFFER_CHARS) {
            errTruncated = true;
            errTail = errHead.slice(-halfStderr);
            errHead = errHead.slice(0, halfStderr);
          }
        } else {
          errTail = (errTail + chunk).slice(-halfStderr);
        }
      });
      const stop = () => {
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            // Child already exited.
          }
        }
      };
      const timer = setTimeout(stop, input.maxSeconds * 1000);
      input.signal?.addEventListener('abort', stop);
      child.on('error', error => {
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', stop);
        reject(error);
      });
      child.on('close', code => {
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', stop);
        if (input.signal?.aborted) {
          reject(ApplicationFailure.retryable('sandbox worker shutting down', 'SandboxShutdown'));
          return;
        }
        const errText = errTruncated ? `${errHead}\n${errTail}` : errHead;
        code === 0
          ? resolve(out)
          : reject(new Error(`opencode exited ${code}: ${truncateHeadTail(errText.trim(), 500)}`));
      });
    });

    return {
      summary: truncateHeadTail(parseOpenCode(output), 2000),
      bashLog: writes ? bashLog(output) : [],
      rawOutput: truncateHeadTail(output, MAX_RAW_OUTPUT_CHARS),
    };
  }
}

/** Selects the configured `AgentRunner` via `AGENT_RUNNER` (defaults to `opencode`). */
export function createAgentRunner(name = process.env.AGENT_RUNNER ?? 'opencode'): AgentRunner {
  const normalized = name.trim().toLowerCase();
  if (normalized === '' || normalized === 'opencode') {
    return new OpenCodeRunner();
  }
  throw new Error(`Unsupported AGENT_RUNNER "${name}" (supported: opencode)`);
}
