import { ApplicationFailure } from '@temporalio/activity';
import { parseUpsertSearchAttributes, type PatchRef, type RunKey } from '../config';
import { discoverLiveSandboxes, type SandboxDiscoveryOptions } from './discovery';
import {
  createDefaultGrantVerifier,
  type GrantVerifier,
  type VerifiedGrant,
  type VerifyGrantInput,
} from './grant';
import { resolveRunUpstreams, servableUpstreams, type McpGatewayConfig } from './mcp/config';
import { resolveTrigger } from './mcp/runContext';
import { decryptTicket, TicketError, type TicketHeader, type TicketPayload, type TicketTrigger } from './mcp/ticket';
import { isReauthMark, type TokenExchangeService } from './mcp/tokenExchange';
import {
  applyRepoAccessDecision,
  applyWriteDecision,
  pendingRepoAccessViews,
  pendingWriteViews,
  readRepoAccessRecords,
  readWriteApprovals,
  type RepoAccessView,
  type WriteApprovalDecision,
  type WriteApprovalView,
} from './mcp/writeApproval';
import type { LlmProxy } from './proxy';
import { branchLinksFor, countAgentRevisions as countAgentCommits, pushPatch } from './git';
import { proposeRepoMemory, type ProposeRepoMemoryArgs, type ProposeRepoMemoryResult } from './repoMemory';
import {
  ensureRunRepoList,
  isReadable,
  readAddedRepos,
  readRepoList,
  recordAllowedBundleBaseCommit,
  repoAccessEnabled,
  upsertGrantedRepos,
} from './repoAccess';
import { PatchStore } from './patchStore';
import { MemoryWorkspaceStore } from './store/memory';
import type { BundleDownloadStore, PatchStoreBackend, RepoGrantStore, RunStore } from './store';
import {
  isWorkspaceError,
  WorkspaceService,
  type ClaimWorkspaceArgs,
  type CommitWorkspaceSnapshotArgs,
  type CreateWorkspaceArgs,
  type DestroyWorkspaceArgs,
  type HeartbeatWorkspaceArgs,
  type ReleaseWorkspaceArgs,
  type VerifyWorkspaceLeaseArgs,
  type WorkspaceLease,
  type WorkspaceRecord,
} from './workspace';
import {
  createDelegationActivities,
  INTERNAL_CHILD_GRANT_PREFIX,
  type DelegationActivitiesDeps,
} from './delegationActivities';
import type { DelegationTarget } from '../delegationTypes';

export type IssueRunKeyArgs = {
  runId: string;
  ttlSeconds: number;
  maxTokens: number;
  /**
   * Present when the workflow was started on a worker that knows about MCP.
   * Omitted for runs already in flight. Never carries an upstream token.
   */
  mcp?: { verified: boolean; requestedBy?: string | null };
  /**
   * Target repository, passed only when the `repo-access` patch is present.
   * The first key of the run records it on `extra.repos` when it is readable.
   * A reissue passes the same values and does not reset the list.
   */
  repo?: string;
  branch?: string;
  /** Optional per-run MCP tool call ceiling enforced in real time by the MCP gateway. */
  maxToolCalls?: number;
  /** Parent delegation workflow id recorded on the run row so sandbox agents can invoke addStep. */
  delegationWorkflowId?: string;
  /** Confirmed plan workflow targets keyed by entityRef for orchestrator-side agent addStep target resolution. */
  delegationAllowedTargets?: Record<string, DelegationTarget>;
};

export type McpRuntime = {
  config: McpGatewayConfig;
  /** Absolute URL sandboxes use for `/mcp`. */
  publicUrl: string;
};

/** Ciphertext only. Plaintext tokens must not appear in activity arguments or results. */
export type AcceptTicketArgs = {
  runId: string;
  workflowId: string;
  verified: boolean;
  requestedBy: string | null;
  ticket?: string;
  maxTokens: number;
  ttlSeconds: number;
};

export type AcceptTicketResult = {
  accepted: boolean;
  trigger?: TicketTrigger;
  refreshIntervalMs?: number;
};

export type ReauthStatus = {
  trigger: 'user' | 'model' | 'automatic';
  pending?: { upstream: string; at: string };
};

export type AcceptReauthArgs = {
  runId: string;
  workflowId: string;
  requestedBy: string | null;
  /** Ciphertext from the `reauth` signal. */
  ticket: string;
};

export type PendingWriteApprovals = {
  pending: WriteApprovalView[];
  /** Omitted when this round has no pending repository requests. */
  repoAccess?: RepoAccessView[];
  /**
   * Repositories the tool added from the allowlist during the round. Omitted
   * when there are none. Present only when asked for.
   */
  reposAdded?: Array<{ repo: string; branch: string }>;
};

export type DecideWriteApprovalsArgs = {
  runId: string;
  /** Pending write ids from this wait. A retry that finds them already decided updates nothing. */
  ids: string[];
  /** Pending repository-access ids decided by the same reply. Omitted on a write-only wait. */
  repoAccessIds?: string[];
  decision: WriteApprovalDecision;
  reason?: string;
  /** Self-reported. Omitted when the signal did not include it, including a timeout. */
  answeredBy?: string;
};

export type RepoAuditStores = {
  grants: RepoGrantStore;
  downloads: BundleDownloadStore;
};

export type RevokeRunKeyArgs = {
  runId: string;
  /** Extend the run row so it outlives this wait (never shortens). */
  extendTtlSeconds?: number;
  /** Waiting metadata; null clears it. Never includes answer text. */
  waiting?: { waiting: boolean; reason: string | null } | null;
};

export type OrchestratorActivities = ReturnType<typeof orchestratorActivities>;

/** What the sandbox may use for one run: a key for the proxy, never the LLM key. */
export function orchestratorActivities(
  proxy: LlmProxy | undefined,
  publicUrl: string,
  grantVerifier: GrantVerifier = createDefaultGrantVerifier(),
  patchStore: PatchStoreBackend = new PatchStore(),
  pushImpl: typeof pushPatch = pushPatch,
  discoveryOptions: SandboxDiscoveryOptions = {},
  mcp?: McpRuntime,
  runStore?: RunStore,
  exchange?: TokenExchangeService,
  audit?: RepoAuditStores,
  workspaceService?: WorkspaceService,
  delegationDeps?: DelegationActivitiesDeps,
) {
  const workspaces =
    workspaceService ??
    new WorkspaceService({
      workspaces: new MemoryWorkspaceStore(),
      patches: patchStore,
    });
  const { _verifyInternalChildGrant, ...delegation } = createDelegationActivities({
    runStore,
    exchange,
    mcpConfig: mcp?.config,
    ...delegationDeps,
  });
  const baseUrl = publicUrl.replace(/\/v1\/?$/, '');
  const snapshotUrls = (record: WorkspaceRecord) => ({
    snapshotUploadUrl: `${baseUrl}/workspaces/${encodeURIComponent(record.id)}/snapshots`,
    heartbeatUrl: `${baseUrl}/workspaces/${encodeURIComponent(record.id)}/heartbeat`,
    leaseHeartbeatMs: workspaces.config.leaseHeartbeatMs,
    leaseTtlMs: workspaces.config.leaseTtlMs,
    maxSnapshotBytes: workspaces.config.maxSnapshotBytes,
    ...(record.latestSnapshot
      ? { snapshotUrl: `${baseUrl}/workspaces/${encodeURIComponent(record.id)}/snapshots/latest` }
      : {}),
  });
  const mapWorkspaceError = (error: unknown): never => {
    if (isWorkspaceError(error)) {
      throw ApplicationFailure.nonRetryable(error.message, error.code);
    }
    throw error;
  };
  return {
    ...delegation,
    async verifyGrant(args: VerifyGrantInput): Promise<VerifiedGrant & { upsertSearchAttributes?: boolean }> {
      const result =
        typeof args.grant === 'string' && args.grant.startsWith(INTERNAL_CHILD_GRANT_PREFIX)
          ? await _verifyInternalChildGrant(args)
          : await grantVerifier.verify(args);
      // Optional field on the activity result; the GrantVerifier contract is unchanged.
      // Omit when on (the default) so existing histories keep matching. Workflow code
      // cannot catch a failed upsert of an unregistered attribute, so operators turn
      // this off with UPSERT_SEARCH_ATTRIBUTES=false.
      if (!parseUpsertSearchAttributes(process.env.UPSERT_SEARCH_ATTRIBUTES)) {
        return { ...result, upsertSearchAttributes: false };
      }
      return result;
    },
    async issueRunKey(args: IssueRunKeyArgs): Promise<RunKey> {
      if (!proxy) throw ApplicationFailure.nonRetryable('No LLM key is configured on the orchestrator', 'NoLlmKey');
      let maxTokens = args.maxTokens;
      if (runStore) {
        const existing = await runStore.find(args.runId, { includeExpired: true });
        if (existing) maxTokens = Math.min(maxTokens, Math.max(0, existing.maxTokens - existing.usedTokens));
      }
      const key = await proxy.issue(args.runId, args.ttlSeconds * 1000, maxTokens);
      const issued: RunKey = { key, baseUrl: publicUrl };
      if (runStore && args.mcp) {
        const verified = args.mcp.verified === true;
        // Only a verified grant names the initiator. Anything else is caller-supplied and dropped.
        const requestedBy = verified ? args.mcp.requestedBy : null;
        const initiator = typeof requestedBy === 'string' && requestedBy.trim() ? requestedBy.trim() : null;
        const stored = await runStore.register({
          runId: args.runId,
          trigger: resolveTrigger(),
          initiator,
          verified,
          upstreams: mcp ? resolveRunUpstreams(mcp.config, verified) : [],
          maxTokens: args.maxTokens,
          ttlMs: args.ttlSeconds * 1000,
        });
        await runStore.extendExpiry(args.runId, args.ttlSeconds * 1000);
        await runStore.setWaiting(args.runId, null);
        if (
          (typeof args.maxToolCalls === 'number' && Number.isInteger(args.maxToolCalls) && args.maxToolCalls > 0) ||
          (typeof args.delegationWorkflowId === 'string' && args.delegationWorkflowId.trim().length > 0) ||
          args.delegationAllowedTargets !== undefined
        ) {
          await runStore.lockRun(args.runId, async record => {
            if (!record) return { result: undefined };
            const extra = { ...record.extra };
            if (typeof args.maxToolCalls === 'number' && Number.isInteger(args.maxToolCalls) && args.maxToolCalls > 0) {
              extra.runMaxCalls = args.maxToolCalls;
            }
            if (typeof args.delegationWorkflowId === 'string' && args.delegationWorkflowId.trim()) {
              extra.delegationWorkflowId = args.delegationWorkflowId.trim();
            }
            if (args.delegationAllowedTargets !== undefined) {
              extra.delegationAllowedTargets = args.delegationAllowedTargets;
            }
            return { result: undefined, update: { extra } };
          });
        }
        if (repoAccessEnabled() && args.repo && args.branch) {
          await ensureRunRepoList(runStore, audit?.grants, {
            runId: args.runId,
            repo: args.repo,
            branch: args.branch,
          });
        }
        if (!mcp) return issued;
        // Repository access serves the built-in tool even when no upstream is configured.
        const hasDelegationTool = Boolean(args.delegationWorkflowId?.trim());
        if (servableUpstreams(mcp.config, stored.upstreams).length === 0 && !repoAccessEnabled() && !hasDelegationTool) {
          return issued;
        }
        return { ...issued, mcpUrl: mcp.publicUrl };
      }
      if (!mcp || !args.mcp) return issued;
      return issued;
    },
    /** Lists live sandbox task queues (`agent-sandbox-<N>`) so workflow replay stays deterministic. */
    async discoverSandboxes(): Promise<string[]> {
      return discoverLiveSandboxes(discoveryOptions);
    },
    /** A repo the orchestrator can read with its own credential is handed to the sandbox as a bundle URL. */
    async sourceFor(args: {
      runId?: string;
      repo: string;
      branch: string;
      baseCommit?: string;
    }): Promise<{ bundleUrl?: string }> {
      if (!isReadable(args.repo)) return {};
      let query = '';
      if (args.baseCommit) {
        if (runStore && args.runId) {
          await recordAllowedBundleBaseCommit(runStore, args.runId, args.repo, args.branch, args.baseCommit);
        }
        query = `?baseCommit=${encodeURIComponent(args.baseCommit)}`;
      }
      return {
        bundleUrl: `${publicUrl.replace(/\/v1\/?$/, '')}/bundle/${args.repo}/${encodeURIComponent(args.branch)}${query}`,
      };
    },
    /** Fetches the patch from the orchestrator store, verifies its SHA-256, applies it, and pushes a new branch. */
    async pushAndOpenPR(args: {
      repo: string;
      baseBranch: string;
      branch: string;
      patchRef: PatchRef;
      title: string;
      revise?: boolean;
    }) {
      let patch: Buffer;
      try {
        patch = await patchStore.readVerified(args.patchRef);
      } catch (error) {
        const err = error as NodeJS.ErrnoException;
        if (err.code === 'ENOENT') {
          throw ApplicationFailure.nonRetryable(
            `patch ${args.patchRef.id} 不在 orchestrator 的 patch store（orchestrator 可能重啟過）`,
            'PatchNotFound',
          );
        }
        const message = err.message;
        if (/mismatch|invalid patch|missing patchRef|larger than/.test(message)) {
          throw ApplicationFailure.nonRetryable(message, 'PatchVerificationFailed');
        }
        throw error;
      }
      // Pushes the branch and opens a PR/MR when GIT_HOST=github|gitlab (SSH fallback returns compareUrl only).
      const pushed = await pushImpl({
        repo: args.repo,
        baseBranch: args.baseBranch,
        branch: args.branch,
        patch,
        title: args.title,
        ...(args.revise ? { revise: true } : {}),
      });
      // Only remove after push succeeds so Temporal activity retries still find the patch.
      await patchStore.remove(args.patchRef.id).catch(() => {});
      return pushed;
    },
    /**
     * Links to an existing branch and its open PR/MR, for display while waiting.
     * Read-only and best effort: a failed lookup returns whatever links are known.
     */
    async branchLinks(args: {
      repo: string;
      baseBranch: string;
      branch: string;
    }): Promise<{ branchUrl?: string; changeUrl?: string }> {
      return branchLinksFor(args);
    },
    /** Counts code-agent commits on `targetBranch` that are not on `baseBranch`. */
    async countAgentRevisions(args: {
      repo: string;
      baseBranch: string;
      targetBranch: string;
    }): Promise<number> {
      return countAgentCommits(args);
    },
    /**
     * Distil a successful coder push into `.ai-chat/memory/*.md` on the same
     * branch. Never fails the run: every error is returned as a status.
     */
    async proposeRepoMemory(args: ProposeRepoMemoryArgs): Promise<ProposeRepoMemoryResult> {
      const result = await proposeRepoMemory(args, proxy ? { llmAuth: proxy.upstreamAuthProvider } : {});
      if (result.status === 'error') {
        console.warn(`[repo-memory] proposeRepoMemory failed: ${result.reason ?? 'unknown error'}`);
      }
      return result;
    },
    /**
     * Validate the user ticket and, when it is usable, store the ciphertext and
     * the header trigger on the run row. The switch off skips decryption.
     * The result never includes a token.
     */
    async acceptTicket(args: AcceptTicketArgs): Promise<AcceptTicketResult> {
      const ticket = typeof args.ticket === 'string' && args.ticket.trim() ? args.ticket.trim() : undefined;
      if (!exchange) {
        if (ticket) console.warn('token exchange is disabled; ignoring the user ticket');
        return { accepted: false };
      }
      const refreshIntervalMs = exchange.config.refreshIntervalMs;
      if (!ticket) return { accepted: false, refreshIntervalMs };
      const opened = openTicket(exchange, ticket);
      if (!opened.ok) {
        console.warn(`ignoring user ticket: ${opened.reason}`);
        return { accepted: false, refreshIntervalMs };
      }
      if (!args.verified || !args.requestedBy) {
        console.warn('ignoring user ticket: grant was not verified');
        return { accepted: false, refreshIntervalMs };
      }
      if (opened.header.workflowId !== args.workflowId) {
        console.warn('ignoring user ticket: workflow id does not match');
        return { accepted: false, refreshIntervalMs };
      }
      if (opened.header.requestedBy !== args.requestedBy) {
        console.warn('ignoring user ticket: requestedBy does not match');
        return { accepted: false, refreshIntervalMs };
      }
      // exp is an intake deadline: checked once, here, when the ticket is accepted.
      if (opened.header.exp * 1000 <= Date.now()) {
        console.warn('ignoring user ticket: past its intake deadline');
        return { accepted: false, refreshIntervalMs };
      }
      if (!opened.payload.refreshToken) {
        console.warn('ignoring user ticket: no refresh token');
        return { accepted: false, refreshIntervalMs };
      }
      if (!runStore) return { accepted: false, refreshIntervalMs };
      const trigger = resolveTrigger({ ticketTrigger: opened.header.trigger });
      await runStore.register({
        runId: args.runId,
        trigger,
        initiator: args.requestedBy,
        verified: true,
        upstreams: mcp ? resolveRunUpstreams(mcp.config, true) : [],
        maxTokens: args.maxTokens,
        ttlMs: args.ttlSeconds * 1000,
      });
      await runStore.lockRun(args.runId, async record => {
        if (!record) return { result: false };
        if (typeof record.extra.ticket === 'string' && record.extra.ticket.length > 0) {
          return { result: false };
        }
        return {
          result: true,
          update: { extra: { ...record.extra, ticket }, trigger: opened.header.trigger },
        };
      });
      return { accepted: true, trigger: opened.header.trigger, refreshIntervalMs };
    },
    /** Refresh the stored user token while a run is waiting. No token in the result. */
    async refreshUserTicket(args: { runId: string }): Promise<{ ok: boolean }> {
      if (!exchange) return { ok: true };
      const refreshed = await exchange.userAccessToken(args.runId, undefined, { force: true });
      return { ok: refreshed.ok };
    },
    /** Whether the run is waiting for the initiator to sign in again. No token in the result. */
    async reauthStatus(args: { runId: string }): Promise<ReauthStatus> {
      const record = await runStore?.find(args.runId, { includeExpired: true });
      if (!record) return { trigger: 'automatic' };
      const pending = isReauthMark(record.extra.reauthRequired)
        ? { upstream: record.extra.reauthRequired.upstream, at: record.extra.reauthRequired.at }
        : undefined;
      return { trigger: record.trigger, ...(pending ? { pending } : {}) };
    },
    /**
     * Replace the stored ciphertext when a re-login ticket matches this run.
     * An invalid ticket is ignored. The result is only `{ accepted }`.
     */
    async acceptReauthTicket(args: AcceptReauthArgs): Promise<{ accepted: boolean }> {
      if (!exchange || !runStore) {
        console.warn('ignoring reauth ticket: token exchange is disabled');
        return { accepted: false };
      }
      const ticket = args.ticket.trim();
      const opened = openTicket(exchange, ticket);
      if (!opened.ok) {
        console.warn(`ignoring reauth ticket: ${opened.reason}`);
        return { accepted: false };
      }
      if (opened.header.workflowId !== args.workflowId) {
        console.warn('ignoring reauth ticket: workflow id does not match');
        return { accepted: false };
      }
      if (!args.requestedBy || opened.header.requestedBy !== args.requestedBy) {
        console.warn('ignoring reauth ticket: requestedBy does not match');
        return { accepted: false };
      }
      if (opened.header.trigger !== 'user' && opened.header.trigger !== 'model') {
        console.warn('ignoring reauth ticket: trigger is not user or model');
        return { accepted: false };
      }
      const record = await runStore.find(args.runId, { includeExpired: true });
      if (!record || (record.trigger !== 'user' && record.trigger !== 'model')) {
        console.warn('ignoring reauth ticket: run has no user trigger');
        return { accepted: false };
      }
      // exp is an intake deadline: checked once, here, when the re-login ticket is accepted.
      if (opened.header.exp * 1000 <= Date.now()) {
        console.warn('ignoring reauth ticket: past its intake deadline');
        return { accepted: false };
      }
      if (!opened.payload.refreshToken) {
        console.warn('ignoring reauth ticket: no refresh token');
        return { accepted: false };
      }
      await runStore.lockRun(args.runId, async current => {
        if (!current) return { result: false };
        const extra: Record<string, unknown> = { ...current.extra, ticket };
        delete extra.reauthRequired;
        return { result: true, update: { extra, trigger: opened.header.trigger } };
      });
      return { accepted: true };
    },
    /**
     * Pending write-tool requests recorded by the gateway. Empty when the run
     * has none. Arguments are already redacted. No token is returned.
     */
    async pendingWriteApprovals(args: {
      runId: string;
      /** Also report repositories added from the allowlist during the round. */
      includeAddedRepos?: boolean;
    }): Promise<PendingWriteApprovals> {
      const record = await runStore?.find(args.runId, { includeExpired: true });
      if (!record) return { pending: [] };
      const pending = pendingWriteViews(record.extra);
      const repoAccess = pendingRepoAccessViews(record.extra);
      const added = args.includeAddedRepos === true ? readAddedRepos(record.extra) : [];
      return {
        pending,
        ...(repoAccess.length === 0 ? {} : { repoAccess }),
        ...(added.length === 0 ? {} : { reposAdded: added }),
      };
    },
    /** Forget the allowlisted repositories reported for the round that just ended. */
    async clearAddedRepos(args: { runId: string }): Promise<void> {
      if (!runStore) return;
      await runStore.lockRun(args.runId, async record => {
        if (!record || record.extra.reposAdded === undefined) return { result: undefined };
        const extra = { ...record.extra };
        delete extra.reposAdded;
        return { result: undefined, update: { extra } };
      });
    },
    /**
     * Approve or reject the pending requests from this wait. Already-decided
     * ids are left alone so an activity retry does not change them again.
     */
    async decideWriteApprovals(args: DecideWriteApprovalsArgs): Promise<{ updated: number }> {
      if (!runStore) return { updated: 0 };
      if (args.decision !== 'approve' && args.decision !== 'reject') return { updated: 0 };
      return runStore.lockRun(args.runId, async record => {
        if (!record) return { result: { updated: 0 } };
        const current = readWriteApprovals(record.extra);
        const applied = applyWriteDecision(current, args.ids, args.decision, {
          reason: args.reason,
          answeredBy: args.answeredBy,
        });
        const repoIds = args.repoAccessIds ?? [];
        const repoApplied = applyRepoAccessDecision(readRepoAccessRecords(record.extra), repoIds, args.decision, {
          reason: args.reason,
          answeredBy: args.answeredBy,
        });
        if (applied.updated === 0 && repoApplied.updated === 0) return { result: { updated: 0 } };
        const answeredBy = args.answeredBy?.trim();
        const approver =
          answeredBy ||
          (args.decision === 'reject' && args.reason === 'timed out waiting for approval' ? 'timeout' : 'unknown');
        for (const row of repoApplied.changed) {
          await audit?.grants.record({
            runId: record.runId,
            repo: row.repo,
            branch: row.branch,
            requester: 'agent',
            initiator: null,
            approver,
            decision: args.decision === 'approve' ? 'granted' : 'rejected',
            reason: (args.decision === 'approve' ? row.reason : args.reason?.trim()) || null,
            expiresAt: record.expiresAt,
          });
        }
        let extra: Record<string, unknown> = {
          ...record.extra,
          writeApprovals: repoApplied.records.length === 0 ? applied.records : [...applied.records, ...repoApplied.records],
        };
        if (args.decision === 'approve' && repoApplied.changed.length > 0) {
          extra = {
            ...extra,
            repos: upsertGrantedRepos(
              readRepoList(extra),
              repoApplied.changed.map(row => ({ repo: row.repo, branch: row.branch })),
            ),
          };
        }
        return {
          result: { updated: applied.updated + repoApplied.updated },
          update: { extra },
        };
      });
    },
    /** Drop the re-login mark and the stored ticket so the run continues without user authorization. */
    async clearReauth(args: { runId: string }): Promise<void> {
      if (!runStore) return;
      await runStore.lockRun(args.runId, async record => {
        if (!record) return { result: undefined };
        const extra = { ...record.extra };
        delete extra.reauthRequired;
        delete extra.ticket;
        return { result: undefined, update: { extra } };
      });
    },
    async revokeRunKey(args: RevokeRunKeyArgs): Promise<{ usedTokens: number; toolCalls?: number }> {
      const revoked = await proxy?.revoke(args.runId);
      const toolCalls = delegationDeps?.mcpCalls
        ? (await delegationDeps.mcpCalls.usage(args.runId)).calls
        : 0;
      const toolMeta = toolCalls > 0 ? { toolCalls } : {};
      if (!runStore) return { usedTokens: revoked?.used ?? 0, ...toolMeta };
      let usedTokens: number;
      if (revoked?.key) {
        const acc = await runStore.accumulateUsage(args.runId, revoked.key, revoked.used);
        usedTokens = acc ? acc.usedTokens : revoked.used;
      } else {
        // The key row is gone (swept after its TTL, which can happen during a long
        // wait). Its usage was already added to the run total when it was revoked
        // before the wait, so report the run's accumulated total instead of 0.
        usedTokens = (await runStore.find(args.runId, { includeExpired: true }))?.usedTokens ?? 0;
      }
      if (args.extendTtlSeconds && args.extendTtlSeconds > 0) {
        await runStore.extendExpiry(args.runId, args.extendTtlSeconds * 1000);
      }
      if (args.waiting !== undefined) {
        await runStore.setWaiting(args.runId, args.waiting);
      }
      if (args.waiting === null) {
        // Final revoke: the run ended. Drop its in-memory tokens and stored ticket.
        await exchange?.forgetRun(args.runId);
      }
      return { usedTokens, ...toolMeta };
    },
    /** Creates a new first-class workspace (optionally with an initial lease). */
    async createWorkspace(args: CreateWorkspaceArgs): Promise<{
      workspace: WorkspaceRecord;
      lease?: WorkspaceLease;
      snapshotUploadUrl: string;
      heartbeatUrl: string;
      leaseHeartbeatMs: number;
      leaseTtlMs: number;
      maxSnapshotBytes: number;
      snapshotUrl?: string;
    }> {
      try {
        const created = await workspaces.create(args);
        return { ...created, ...snapshotUrls(created.workspace) };
      } catch (error) {
        return mapWorkspaceError(error);
      }
    },
    /** Claims a lease on an existing workspace and re-checks repository permissions. */
    async claimWorkspaceLease(args: ClaimWorkspaceArgs): Promise<{
      workspace: WorkspaceRecord;
      lease: WorkspaceLease;
      snapshotUploadUrl: string;
      heartbeatUrl: string;
      leaseHeartbeatMs: number;
      leaseTtlMs: number;
      maxSnapshotBytes: number;
      snapshotUrl?: string;
    }> {
      try {
        const claimed = await workspaces.claimLease(args);
        return { ...claimed, ...snapshotUrls(claimed.workspace) };
      } catch (error) {
        return mapWorkspaceError(error);
      }
    },
    /** Verifies a parent-delegated lease handed down to a child workflow without claiming a new lease. */
    async verifyWorkspaceLease(args: VerifyWorkspaceLeaseArgs): Promise<{
      workspace: WorkspaceRecord;
      lease: WorkspaceLease;
      snapshotUploadUrl: string;
      heartbeatUrl: string;
      leaseHeartbeatMs: number;
      leaseTtlMs: number;
      maxSnapshotBytes: number;
      snapshotUrl?: string;
    }> {
      try {
        const verified = await workspaces.verifyLease(args);
        return { ...verified, ...snapshotUrls(verified.workspace) };
      } catch (error) {
        return mapWorkspaceError(error);
      }
    },
    /** Renews an active workspace lease via activity heartbeat. */
    async heartbeatWorkspaceLease(args: HeartbeatWorkspaceArgs): Promise<WorkspaceLease> {
      try {
        return await workspaces.heartbeatLease(args);
      } catch (error) {
        return mapWorkspaceError(error);
      }
    },
    /** Advances the workspace's latestSnapshot pointer after a snapshot blob has been stored. */
    async commitWorkspaceSnapshot(args: CommitWorkspaceSnapshotArgs): Promise<WorkspaceRecord> {
      try {
        return await workspaces.commitSnapshot(args);
      } catch (error) {
        return mapWorkspaceError(error);
      }
    },
    /** Releases a held workspace lease. */
    async releaseWorkspaceLease(args: ReleaseWorkspaceArgs): Promise<WorkspaceRecord> {
      try {
        return await workspaces.releaseLease(args);
      } catch (error) {
        return mapWorkspaceError(error);
      }
    },
    /** Marks a workspace destroyed with tombstone retention and removes its snapshot blob. */
    async destroyWorkspace(args: DestroyWorkspaceArgs): Promise<WorkspaceRecord> {
      try {
        return await workspaces.destroy(args);
      } catch (error) {
        return mapWorkspaceError(error);
      }
    },
    /** Inspects one workspace owned by the caller (including expired/destroyed tombstones). */
    async inspectWorkspace(args: { workspaceId: string; owner: string }): Promise<WorkspaceRecord> {
      try {
        return await workspaces.inspect(args.workspaceId, args.owner);
      } catch (error) {
        return mapWorkspaceError(error);
      }
    },
    /** Lists workspaces owned by the caller without waking any sandbox. */
    async listWorkspaces(args: { owner: string; includeTombstones?: boolean }): Promise<WorkspaceRecord[]> {
      try {
        return await workspaces.list(args.owner, { includeTombstones: args.includeTombstones });
      } catch (error) {
        return mapWorkspaceError(error);
      }
    },
  };
}

function openTicket(
  exchange: TokenExchangeService,
  ticket: string,
): { ok: true; header: TicketHeader; payload: TicketPayload } | { ok: false; reason: string } {
  try {
    const opened = decryptTicket(exchange.config.key, ticket);
    return { ok: true, header: opened.header, payload: opened.payload };
  } catch (error) {
    if (error instanceof TicketError && error.code === 'unsupported') {
      return { ok: false, reason: 'unsupported alg or enc' };
    }
    return { ok: false, reason: 'could not decrypt' };
  }
}
