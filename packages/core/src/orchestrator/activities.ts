// TODO(refactor): migrate remaining activities in Commits 3-8
import type {
  OrchestratorActivities,
  RepoAuditStores,
} from '../usecases/ports/orchestratorActivities';
import { createDefaultGrantVerifier } from '../adapters/grant/grantEnv';
import { createRunKeyActivities, createVerifyGrantActivity } from '../adapters/temporal-activities/grantAndKey';
import type { GrantVerifier } from '../usecases/ports/grantVerifier';
import type { SandboxDiscoveryOptions } from '../adapters/temporal-client/discovery';
import { createWorkspaceActivities } from '../adapters/temporal-activities/workspace';
import { resolveRunUpstreams, type McpRuntime } from '../adapters/mcp/config';
import { resolveTrigger } from '../adapters/mcp/runContext';
import { openAndVerifyTicket } from '../adapters/token-exchange/ticketIntake';
import { isReauthMark, type TokenExchangeService } from '../adapters/token-exchange/tokenExchangeService';
import {
  applyRepoAccessDecision,
  applyWriteDecision,
  pendingRepoAccessViews,
  pendingWriteViews,
  readAddedRepos,
  readRepoAccessRecords,
  readRepoList,
  readWriteApprovals,
  upsertGrantedRepos,
} from '../domain/security/approvalRecords';
import type { LlmProxy } from '../adapters/http/orchestratorHttpServer';
import type { pushPatch } from '../adapters/git-cli/gitCli';
import { createGitAndMemoryActivities } from '../adapters/temporal-activities/gitAndMemory';
import { PatchStore } from '../adapters/store-memory/filePatchStore';
import { MemoryWorkspaceStore } from '../adapters/store-memory/memoryStores';
import type { PatchStoreBackend, RunStore } from '../domain/ledger/ports';
import { WorkspaceService } from '../adapters/env-config/workspaceEntry';
import {
  createDelegationActivities,
  INTERNAL_CHILD_GRANT_PREFIX,
  type DelegationActivitiesDeps,
} from './delegationActivities';

export type * from '../usecases/ports/orchestratorActivities';

export function orchestratorActivities(
  proxy: LlmProxy | undefined,
  publicUrl: string,
  grantVerifier: GrantVerifier = createDefaultGrantVerifier(),
  patchStore: PatchStoreBackend = new PatchStore(),
  pushImpl: typeof pushPatch | undefined = undefined,
  discoveryOptions: SandboxDiscoveryOptions = {},
  mcp?: McpRuntime,
  runStore?: RunStore,
  exchange?: TokenExchangeService,
  audit?: RepoAuditStores,
  workspaceService?: WorkspaceService,
  delegationDeps?: DelegationActivitiesDeps,
): OrchestratorActivities {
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
  return {
    ...delegation,
    ...createGitAndMemoryActivities({
      publicUrl,
      patchStore,
      pushImpl,
      runStore,
      llmAuth: proxy?.upstreamAuthProvider,
    }),
    ...createWorkspaceActivities(workspaces, publicUrl, discoveryOptions),
    verifyGrant: createVerifyGrantActivity({
      grantVerifier,
      internalChildGrantPrefix: INTERNAL_CHILD_GRANT_PREFIX,
      verifyInternalChildGrant: _verifyInternalChildGrant,
    }),
    ...createRunKeyActivities({
      proxy,
      publicUrl,
      mcp,
      runStore,
      repoGrants: audit?.grants,
      exchange,
      mcpCalls: delegationDeps?.mcpCalls,
    }),
    /**
     * Validate the user ticket and, when it is usable, store the ciphertext and
     * the header trigger on the run row. The switch off skips decryption.
     * The result never includes a token.
     */
    async acceptTicket(args) {
      const ticket = typeof args.ticket === 'string' && args.ticket.trim() ? args.ticket.trim() : undefined;
      if (!exchange) {
        if (ticket) console.warn('token exchange is disabled; ignoring the user ticket');
        return { accepted: false };
      }
      const refreshIntervalMs = exchange.config.refreshIntervalMs;
      if (!ticket) return { accepted: false, refreshIntervalMs };
      const { workflowId, requestedBy } = args;
      const verified = args.verified && Boolean(requestedBy);
      const opened = openAndVerifyTicket(exchange.config.key, ticket, {
        workflowId,
        requestedBy,
        verified,
        now: Date.now(),
      });
      if (!opened.ok) {
        console.warn(`ignoring user ticket: ${opened.reason}`);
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
    async refreshUserTicket(args) {
      if (!exchange) return { ok: true };
      const refreshed = await exchange.userAccessToken(args.runId, undefined, { force: true });
      return { ok: refreshed.ok };
    },
    /** Whether the run is waiting for the initiator to sign in again. No token in the result. */
    async reauthStatus(args) {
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
    async acceptReauthTicket(args) {
      if (!exchange || !runStore) {
        console.warn('ignoring reauth ticket: token exchange is disabled');
        return { accepted: false };
      }
      const ticket = args.ticket.trim();
      const opened = openAndVerifyTicket(exchange.config.key, ticket, {
        workflowId: args.workflowId,
        requestedBy: args.requestedBy,
        now: Date.now(),
      });
      if (!opened.ok) {
        console.warn(`ignoring reauth ticket: ${opened.reason}`);
        return { accepted: false };
      }
      const record = await runStore.find(args.runId, { includeExpired: true });
      if (!record || record.trigger === 'automatic') {
        console.warn('ignoring reauth ticket: run has no user trigger');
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
    async pendingWriteApprovals(args) {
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
    async clearAddedRepos(args) {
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
    async decideWriteApprovals(args) {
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
    async clearReauth(args) {
      if (!runStore) return;
      await runStore.lockRun(args.runId, async record => {
        if (!record) return { result: undefined };
        const extra = { ...record.extra };
        delete extra.reauthRequired;
        delete extra.ticket;
        return { result: undefined, update: { extra } };
      });
    },
  };
}
