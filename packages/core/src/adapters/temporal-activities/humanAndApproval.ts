import type { RepoGrantStore, RunStore } from '../../domain/ledger/ports';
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
} from '../../domain/security/approvalRecords';
import type { OrchestratorActivities } from '../../usecases/ports/orchestratorActivities';
import { resolveRunUpstreams, type McpRuntime } from '../mcp/config';
import { openAndVerifyTicket } from '../token-exchange/ticketIntake';
import { isReauthMark, type TokenExchangeService } from '../token-exchange/tokenExchangeService';

export type HumanAndApprovalDeps = {
  exchange?: TokenExchangeService;
  mcp?: McpRuntime;
  runStore?: RunStore;
  repoGrants?: RepoGrantStore;
};

type HumanAndApprovalActivities = Pick<
  OrchestratorActivities,
  | 'acceptTicket'
  | 'refreshUserTicket'
  | 'reauthStatus'
  | 'acceptReauthTicket'
  | 'clearReauth'
  | 'pendingWriteApprovals'
  | 'clearAddedRepos'
  | 'decideWriteApprovals'
>;

/** User tickets and approvals of one run. No result includes a token. */
export function createHumanAndApprovalActivities({
  exchange,
  mcp,
  runStore,
  repoGrants,
}: HumanAndApprovalDeps): HumanAndApprovalActivities {
  /** Removes `keys` from the run's extra data. */
  async function forget(runId: string, ...keys: string[]): Promise<void> {
    await runStore?.lockRun(runId, async record => {
      if (!record || keys.every(key => record.extra[key] === undefined)) return { result: undefined };
      const extra = { ...record.extra };
      for (const key of keys) delete extra[key];
      return { result: undefined, update: { extra } };
    });
  }

  return {
    /**
     * Validate the user ticket and, when it is usable, store the ciphertext and
     * the header trigger on the run row. The switch off skips decryption.
     */
    async acceptTicket(args) {
      const { runId, workflowId, requestedBy, maxTokens } = args;
      const ticket = typeof args.ticket === 'string' ? args.ticket.trim() : '';
      if (!exchange) {
        if (ticket) console.warn('token exchange is disabled; ignoring the user ticket');
        return { accepted: false };
      }
      const { key, refreshIntervalMs } = exchange.config;
      if (!ticket) return { accepted: false, refreshIntervalMs };
      const verified = args.verified && Boolean(requestedBy);
      const opened = openAndVerifyTicket(key, ticket, { workflowId, requestedBy, verified, now: Date.now() });
      if (!opened.ok) {
        console.warn(`ignoring user ticket: ${opened.reason}`);
        return { accepted: false, refreshIntervalMs };
      }
      if (!runStore) return { accepted: false, refreshIntervalMs };
      const { trigger } = opened.header;
      await runStore.register({
        runId,
        trigger,
        initiator: requestedBy,
        verified: true,
        upstreams: mcp ? resolveRunUpstreams(mcp.config, true) : [],
        maxTokens,
        ttlMs: args.ttlSeconds * 1000,
      });
      // A ticket that is already stored may be newer: the exchange service rotates it.
      await runStore.lockRun(runId, async record =>
        !record || record.extra.ticket
          ? { result: undefined }
          : { result: undefined, update: { extra: { ...record.extra, ticket }, trigger } },
      );
      return { accepted: true, trigger, refreshIntervalMs };
    },
    /** Refresh the stored user token while a run is waiting. */
    async refreshUserTicket({ runId }) {
      if (!exchange) return { ok: true };
      const { ok } = await exchange.userAccessToken(runId, undefined, { force: true });
      return { ok };
    },
    /** Whether the run is waiting for the initiator to sign in again. */
    async reauthStatus({ runId }) {
      const record = await runStore?.find(runId, { includeExpired: true });
      if (!record) return { trigger: 'automatic' };
      const mark = record.extra.reauthRequired;
      const pending = isReauthMark(mark) ? { upstream: mark.upstream, at: mark.at } : undefined;
      return { trigger: record.trigger, ...(pending ? { pending } : {}) };
    },
    /**
     * Replace the stored ciphertext when a re-login ticket matches this run.
     * An invalid ticket is ignored. The result is only `{ accepted }`.
     */
    async acceptReauthTicket({ runId, workflowId, requestedBy, ...args }) {
      const refuse = (reason: string) => {
        console.warn(`ignoring reauth ticket: ${reason}`);
        return { accepted: false };
      };
      if (!exchange || !runStore) return refuse('token exchange is disabled');
      const ticket = args.ticket.trim();
      const opened = openAndVerifyTicket(exchange.config.key, ticket, { workflowId, requestedBy, now: Date.now() });
      if (!opened.ok) return refuse(opened.reason);
      const run = await runStore.find(runId, { includeExpired: true });
      if (!run || run.trigger === 'automatic') return refuse('run has no user trigger');
      await runStore.lockRun(runId, async record => {
        if (!record) return { result: undefined };
        const { reauthRequired: _reauthRequired, ...extra } = record.extra;
        return { result: undefined, update: { extra: { ...extra, ticket }, trigger: opened.header.trigger } };
      });
      return { accepted: true };
    },
    /** Drop the re-login mark and the stored ticket so the run continues without user authorization. */
    clearReauth: ({ runId }) => forget(runId, 'reauthRequired', 'ticket'),
    /** Pending requests recorded by the gateway. Arguments are already redacted. */
    async pendingWriteApprovals({ runId, includeAddedRepos }) {
      const record = await runStore?.find(runId, { includeExpired: true });
      if (!record) return { pending: [] };
      const repoAccess = pendingRepoAccessViews(record.extra);
      const reposAdded = includeAddedRepos === true ? readAddedRepos(record.extra) : [];
      return {
        pending: pendingWriteViews(record.extra),
        ...(repoAccess.length > 0 ? { repoAccess } : {}),
        ...(reposAdded.length > 0 ? { reposAdded } : {}),
      };
    },
    /** Forget the allowlisted repositories reported for the round that just ended. */
    clearAddedRepos: ({ runId }) => forget(runId, 'reposAdded'),
    /**
     * Approve or reject the pending requests from this wait. Already-decided
     * ids are left alone so an activity retry does not change them again.
     */
    async decideWriteApprovals({ runId, ids, repoAccessIds = [], decision, reason, answeredBy }) {
      if (!runStore || (decision !== 'approve' && decision !== 'reject')) return { updated: 0 };
      const approved = decision === 'approve';
      const timedOut = !approved && reason === 'timed out waiting for approval';
      const approver = answeredBy?.trim() || (timedOut ? 'timeout' : 'unknown');
      return runStore.lockRun(runId, async record => {
        if (!record) return { result: { updated: 0 } };
        const meta = { reason, answeredBy };
        const writes = applyWriteDecision(readWriteApprovals(record.extra), ids, decision, meta);
        const repos = applyRepoAccessDecision(readRepoAccessRecords(record.extra), repoAccessIds, decision, meta);
        const updated = writes.updated + repos.updated;
        if (updated === 0) return { result: { updated } };
        for (const { repo, branch, reason: requestReason } of repos.changed) {
          await repoGrants?.record({
            runId: record.runId,
            repo,
            branch,
            requester: 'agent',
            initiator: null,
            approver,
            decision: approved ? 'granted' : 'rejected',
            reason: (approved ? requestReason : reason?.trim()) || null,
            expiresAt: record.expiresAt,
          });
        }
        const granted = approved ? repos.changed.map(({ repo, branch }) => ({ repo, branch })) : [];
        return {
          result: { updated },
          update: {
            extra: {
              ...record.extra,
              writeApprovals: [...writes.records, ...repos.records],
              ...(granted.length > 0 ? { repos: upsertGrantedRepos(readRepoList(record.extra), granted) } : {}),
            },
          },
        };
      });
    },
  };
}
