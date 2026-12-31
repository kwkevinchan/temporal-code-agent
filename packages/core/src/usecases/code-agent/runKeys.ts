import type { RunKey } from '../../domain/shared/constants';
import { readTokenDetail, type TokenDetail } from '../../domain/shared/tokenDetail';
import type { IssueRunKeyArgs, OrchestratorActivities } from '../ports/orchestratorActivities';

type RunKeySettings = Pick<IssueRunKeyArgs, 'runId' | 'ttlSeconds' | 'maxTokens' | 'mcp'>;

/** The run's key for the LLM proxy and what the run has used. A run that waits for a person holds no key. */
export class RunKeys {
  current?: RunKey;
  usedTokens = 0;
  toolCalls = 0;
  /** Each revoke returns the totals of the run, so a later one replaces an earlier one. */
  tokenDetail: TokenDetail = {};
  /** Target repository, passed only when the `repo-access` patch is present. */
  repository?: { repo: string; branch: string };

  constructor(
    private readonly orchestrator: Pick<OrchestratorActivities, 'issueRunKey' | 'revokeRunKey'>,
    private readonly settings: RunKeySettings,
    private readonly waitSeconds: number,
  ) {}

  /** Issues a key for the tokens that are left. */
  async issue(): Promise<void> {
    this.current = await this.orchestrator.issueRunKey({
      ...this.settings,
      maxTokens: Math.max(0, this.settings.maxTokens - this.usedTokens),
      ...this.repository,
    });
  }

  /** Revokes the key before a wait. Returns whether there was one. */
  async pause(reason: string): Promise<boolean> {
    if (!this.current) return false;
    const revoked = await this.orchestrator.revokeRunKey({
      runId: this.settings.runId,
      extendTtlSeconds: this.waitSeconds,
      waiting: { waiting: true, reason },
    });
    const { usedTokens, toolCalls } = revoked;
    this.tokenDetail = { ...this.tokenDetail, ...readTokenDetail(revoked) };
    this.usedTokens = usedTokens;
    this.toolCalls = Math.max(this.toolCalls, toolCalls ?? 0);
    this.current = undefined;
    return true;
  }

  /** The final revoke. It also drops the run's stored ticket. */
  async close(): Promise<void> {
    const revoked = await this.orchestrator.revokeRunKey({
      runId: this.settings.runId,
      waiting: null,
    });
    const { usedTokens, toolCalls } = revoked;
    this.tokenDetail = { ...this.tokenDetail, ...readTokenDetail(revoked) };
    this.usedTokens = Math.max(this.usedTokens, usedTokens);
    this.toolCalls = Math.max(this.toolCalls, toolCalls ?? 0);
  }

  /** A key for the snapshot upload: the current one, or a short one without tokens after a wait. */
  async forSnapshot(): Promise<string> {
    if (this.current) return this.current.key;
    const { runId, mcp } = this.settings;
    const issued = await this.orchestrator.issueRunKey({ runId, ttlSeconds: 300, maxTokens: 0, mcp });
    return issued.key;
  }
}
