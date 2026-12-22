import { createHmac, randomBytes } from 'node:crypto';
import { ApplicationFailure } from '@temporalio/activity';
import type { JtiStore, McpCallLogStore, RunStore } from '../../domain/ledger/ports';
import { hasOtherOwner } from '../../domain/ledger/rules';
import type { VerifiedGrant, VerifyGrantInput } from '../../usecases/ports/grantVerifier';
import type { OrchestratorActivities } from '../../usecases/ports/orchestratorActivities';
import type { QuotaWorkflowClient } from '../../usecases/ports/workflowRuntime';
import { deliverResult } from '../backstage-delivery/deliverResult';
import { parseDelegationConfig, type DelegationOrchestratorConfig } from '../env-config/delegationEnv';
import { mintInternalChildGrant, verifyInternalChildGrant } from '../grant/internalChildGrant';
import { resolveRunUpstreams, type McpGatewayConfig } from '../mcp/config';
import { MemoryJtiStore } from '../store-memory/memoryStores';
import { decryptTicket, encryptTicket } from '../token-exchange/ticket';
import { openAndVerifyTicket } from '../token-exchange/ticketIntake';
import type { TokenExchangeService } from '../token-exchange/tokenExchangeService';

export {
  createDelegationAddStepHandler,
  DelegationStepRequestError,
  type DelegationAddStepHandler,
  type DelegationTargetResolver,
} from '../../usecases/delegation/addStep';
export type {
  AcceptDelegationAuthArgs,
  DeliverDelegationResultArgs,
  DeliverDelegationResultOutput,
  PrepareChildDelegationArgs,
  PrepareChildDelegationResult,
} from '../../usecases/ports/orchestratorActivities';
export { RESULT_DELIVERY_TIMEOUT_MS } from '../backstage-delivery/deliverResult';
export {
  DEFAULT_DELEGATION_RESULT_ACTION_ID,
  DEFAULT_DELEGATION_RESULT_PLUGIN_ID,
  parseDelegationConfig,
  type DelegationOrchestratorConfig,
} from '../env-config/delegationEnv';
export {
  INTERNAL_CHILD_GRANT_PREFIX,
  mintInternalChildGrant,
  verifyInternalChildGrant,
  type InternalChildGrantClaims,
} from '../grant/internalChildGrant';
export { createTemporalQuotaClient } from '../temporal-client/quotaClient';
export type { QuotaWorkflowClient };

const CHILD_TICKET_TTL_SECONDS = 300;

export type DelegationActivitiesDeps = {
  runStore?: RunStore;
  exchange?: TokenExchangeService;
  mcpCalls?: McpCallLogStore;
  mcpConfig?: McpGatewayConfig;
  quotaClient?: QuotaWorkflowClient;
  jtiStore?: JtiStore;
  /** Shared secret for internal parent->child grants (falls back to TOKEN_EXCHANGE_KEY / ASYNC_TASK_GRANT_SECRET / ephemeral key). */
  internalGrantSecret?: Buffer;
  /** Process environment override used when resolving fallback secrets and configuration. */
  env?: NodeJS.ProcessEnv;
  config?: DelegationOrchestratorConfig;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

/** The last fallback is a random key, which only works with one orchestrator replica. */
export function resolveInternalGrantSecret(
  { exchange, internalGrantSecret }: DelegationActivitiesDeps,
  env: NodeJS.ProcessEnv = process.env,
): Buffer {
  if (internalGrantSecret && internalGrantSecret.length >= 16) return internalGrantSecret;
  const grantSecret = env.ASYNC_TASK_GRANT_SECRET?.trim();
  const sharedKey = exchange?.config.key ?? (grantSecret ? Buffer.from(grantSecret, 'utf8') : undefined);
  if (!sharedKey) return randomBytes(32);
  return createHmac('sha256', sharedKey).update('internal-child-grant-v1').digest();
}

type DelegationActivityName =
  | 'acceptDelegationAuth'
  | 'extendDelegationRunExpiry'
  | 'prepareChildDelegation'
  | 'revokeDelegationAuth'
  | 'runToolCallCount'
  | 'deliverDelegationResult'
  | 'requestQuotaSlot'
  | 'releaseQuotaSlot'
  | 'cancelQuotaRequest'
  | 'isWorkflowRunning';

export type DelegationActivities = Pick<OrchestratorActivities, DelegationActivityName> & {
  /** Verifies an orchestrator-minted internal child grant (never exported as a public API). */
  _verifyInternalChildGrant(input: VerifyGrantInput): Promise<VerifiedGrant>;
};

export function createDelegationActivities(deps: DelegationActivitiesDeps = {}): DelegationActivities {
  const { exchange, fetchImpl = fetch, mcpCalls, mcpConfig, now = Date.now, quotaClient, runStore } = deps;
  const internalGrantSecret = resolveInternalGrantSecret(deps, deps.env ?? process.env);
  const jtiStore = deps.jtiStore ?? new MemoryJtiStore(now);

  /** Re-encrypts the parent's ticket for a child. Without a usable ticket the child only gets a grant. */
  function childTicket(rawTicket: unknown, owner: string, childWorkflowId: string): string | undefined {
    if (!exchange || typeof rawTicket !== 'string' || !rawTicket) return undefined;
    const { key } = exchange.config;
    try {
      const { header, payload } = decryptTicket(key, rawTicket);
      if (header.requestedBy !== owner || !payload.refreshToken) return undefined;
      return encryptTicket(
        key,
        {
          alg: 'dir',
          enc: 'A256GCM',
          workflowId: childWorkflowId,
          requestedBy: owner,
          trigger: header.trigger,
          exp: Math.floor(now() / 1000) + CHILD_TICKET_TTL_SECONDS,
        },
        payload,
      );
    } catch {
      return undefined;
    }
  }

  return {
    _verifyInternalChildGrant: input => verifyInternalChildGrant(internalGrantSecret, input, { jtiStore, now }),

    /**
     * Validates an encrypted offline-token JWE ticket, stores only its ciphertext
     * on the run row with `offlineDelegation: true` so every downstream tool call
     * performs a fresh exchange and rotates the stored refresh token, and never
     * returns plaintext token material.
     */
    async acceptDelegationAuth({ runId, workflowId, verified, owner, maxTokens, ttlSeconds, ...args }) {
      const ticket = typeof args.ticket === 'string' ? args.ticket.trim() : '';
      if (!ticket || !exchange || !runStore || !verified || !owner.trim()) return { accepted: false };
      const opened = openAndVerifyTicket(exchange.config.key, ticket, { workflowId, requestedBy: owner, now: now() });
      if (!opened.ok) return { accepted: false };
      const { trigger } = opened.header;
      await runStore.register({
        runId,
        trigger,
        initiator: owner,
        verified: true,
        upstreams: mcpConfig ? resolveRunUpstreams(mcpConfig, true) : [],
        maxTokens,
        ttlMs: ttlSeconds * 1000,
      });
      await runStore.lockRun(runId, async record => {
        if (!record) return { result: undefined };
        const extra = { ...record.extra, ticket, offlineDelegation: true, delegationWorkflowId: workflowId };
        return { result: undefined, update: { trigger, extra } };
      });
      return { accepted: true };
    },

    /**
     * Extends the run record TTL while a delegation is waiting (for example during
     * a 24h approval wait after 7h of quota queueing) so `extra.ticket` is not swept
     * before resuming, delivering results, or revoking the offline token.
     */
    async extendDelegationRunExpiry({ runId, ttlSeconds }) {
      if (!runStore || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0) return;
      await runStore.extendExpiry(runId, Math.ceil(ttlSeconds * 1000));
    },

    /**
     * Mints a fresh single-use child-bound internal grant and (when the parent run
     * holds an encrypted ticket) re-encrypts a child-bound JWE ticket in orchestrator
     * memory so the parent's grant/ticket are never replayed or rejected by the child.
     */
    async prepareChildDelegation({ parentRunId, approvedBy, verified, ...args }) {
      const owner = args.owner.trim();
      const childWorkflowId = args.childWorkflowId.trim();
      if (!verified || !owner || !childWorkflowId) return {};
      const parent = await runStore?.find(parentRunId, { includeExpired: true });
      if (hasOtherOwner(parent, owner)) {
        throw ApplicationFailure.nonRetryable(
          'parent run owner does not match child delegation owner',
          'DelegationOwnerMismatch',
        );
      }
      const grant = mintInternalChildGrant(internalGrantSecret, {
        parentRunId,
        childWorkflowId,
        owner,
        approvedBy,
        nowMs: now(),
      });
      const ticket = childTicket(parent?.extra.ticket, owner, childWorkflowId);
      return { grant, ...(ticket ? { ticket } : {}) };
    },

    /**
     * Actively revokes the latest rotated offline refresh token at the IdP and
     * wipes the encrypted ticket and in-memory secrets from the orchestrator.
     */
    async revokeDelegationAuth({ runId }) {
      if (!exchange) return { revoked: false };
      await exchange.forgetRun(runId, { revoke: true });
      return { revoked: true };
    },

    /** Returns the number of counted MCP tool calls executed by a run (including MCP `isError: true`). */
    async runToolCallCount({ runId }) {
      return mcpCalls ? mcpCalls.usage(runId) : { calls: 0, bytes: 0 };
    },

    async deliverDelegationResult(args) {
      const config = deps.config ?? parseDelegationConfig();
      return deliverResult({ config, exchange, fetchImpl, runStore }, args);
    },

    async requestQuotaSlot({ quotaWorkflowId, owner, delegationWorkflowId, taskQueue, ...args }) {
      if (!quotaClient) {
        throw ApplicationFailure.nonRetryable('quota workflow client is not configured', 'QuotaClientNotConfigured');
      }
      const { maxConcurrentPerUser } = deps.config ?? parseDelegationConfig();
      await quotaClient.signalWithStartRequest({
        quotaWorkflowId,
        owner,
        maxConcurrent: args.maxConcurrent ?? maxConcurrentPerUser,
        delegationWorkflowId,
        taskQueue,
      });
    },

    async releaseQuotaSlot(args) {
      await quotaClient?.signalRelease(args);
    },

    async cancelQuotaRequest(args) {
      await quotaClient?.signalCancel(args);
    },

    /** Checks whether a tracked active delegation workflow is still RUNNING (used by userQuotaWorkflow liveness sweeps). */
    async isWorkflowRunning({ workflowId }) {
      return { running: (await quotaClient?.isWorkflowRunning?.(workflowId)) ?? true };
    },
  };
}
