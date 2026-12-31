export type AgentRole = 'coder' | 'researcher';

export type AgentRunInput = {
  /** Checked-out git worktree directory the agent runs in. */
  workdir: string;
  /** Task specification or question for the agent. */
  spec: string;
  /** Execution role: coder may edit/run commands; researcher is read-only. */
  role: AgentRole;
  /** Orchestrator proxy base URL (OpenAI-compatible). */
  llmBaseUrl: string;
  /** Short-lived per-run proxy bearer key. */
  runKey: string;
  /** Orchestrator MCP gateway for this run. The run key is not embedded in the URL. */
  mcpUrl?: string;
  /** coder: also ask for the pull request title, and for the description when there is a template. */
  changeRequest?: {
    titlePrompt?: string;
    titleFormat?: string;
    /** Untrusted text. */
    template?: string;
  };
  /** The step does not push or open a pull or merge request. */
  noPullRequest?: boolean;
  /** Absolute directory of read-only reference repositories, outside the worktree. */
  refsDir?: string;
  /** OpenCode session id to resume via `-s <sessionId>` (never `--continue`). */
  sessionId?: string;
  /** Hard wall-clock limit in seconds. */
  maxSeconds: number;
  /** Optional abort signal from the Temporal activity context. */
  signal?: AbortSignal;
};

export type AgentRunResult = {
  /** Final summary text returned by the agent. */
  summary: string;
  /** One-line summaries of shell commands run by the agent. */
  bashLog: string[];
  /** OpenCode session id observed in the JSON event stream. */
  sessionId?: string;
};

/**
 * Abstraction over the CLI/coding agent executed inside a sandbox workspace
 * (OpenCode today; Claude Code, Aider, etc. in the future).
 *
 * Sandbox activities own workspace locking, read-only chmod, heartbeats, and
 * patch collection; runners only configure, invoke, and parse the agent.
 */
export interface AgentRunner {
  readonly name: string;
  run(input: AgentRunInput): Promise<AgentRunResult>;
}
