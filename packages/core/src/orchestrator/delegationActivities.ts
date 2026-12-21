import { ApplicationFailure } from '@temporalio/activity';
import type { Client } from '@temporalio/client';
import {
  cancelQuotaRequest,
  DEFAULT_MAX_CONCURRENT_PER_USER,
  releaseQuotaSlot,
  requestQuotaSlot,
  type DelegationFinalResult,
  type DelegationResultDeliveryConfig,
} from '../delegationTypes';
import { resolveRunUpstreams, type McpGatewayConfig } from './mcp/config';
import { decryptTicket, readJwtSub, TicketError } from './mcp/ticket';
import type { TokenExchangeService } from './mcp/tokenExchange';
import type { McpCallLogStore, RunStore } from './store';

export const DEFAULT_DELEGATION_RESULT_PLUGIN_ID = 'ai-chat';
export const DEFAULT_DELEGATION_RESULT_ACTION_ID = 'deliver-delegation-result';
export const RESULT_DELIVERY_TIMEOUT_MS = 15_000;

export type DelegationOrchestratorConfig = {
  backstageBaseUrl?: string;
  backstageAuthUrl?: string;
  resultPluginId: string;
  resultActionId: string;
  maxConcurrentPerUser: number;
};

function parseOptionalHttpUrl(raw: string | undefined, name: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${name} must be an http(s) URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${name} must be an http(s) URL`);
  }
  return trimmed.replace(/\/+$/, '');
}

export function parseDelegationConfig(env: NodeJS.ProcessEnv = process.env): DelegationOrchestratorConfig {
  const backstageBaseUrl = parseOptionalHttpUrl(env.DELEGATION_BACKSTAGE_BASE_URL, 'DELEGATION_BACKSTAGE_BASE_URL');
  const explicitAuthUrl = parseOptionalHttpUrl(env.DELEGATION_BACKSTAGE_AUTH_URL, 'DELEGATION_BACKSTAGE_AUTH_URL');
  const backstageAuthUrl =
    explicitAuthUrl ?? (backstageBaseUrl ? `${backstageBaseUrl}/api/auth/keycloak-bearer/refresh` : undefined);
  const resultPluginId = env.DELEGATION_RESULT_PLUGIN_ID?.trim() || DEFAULT_DELEGATION_RESULT_PLUGIN_ID;
  const resultActionId = env.DELEGATION_RESULT_ACTION_ID?.trim() || DEFAULT_DELEGATION_RESULT_ACTION_ID;
  const rawMax = env.DELEGATION_MAX_CONCURRENT_PER_USER?.trim();
  let maxConcurrentPerUser = DEFAULT_MAX_CONCURRENT_PER_USER;
  if (rawMax) {
    const n = Number(rawMax);
    if (!Number.isInteger(n) || n < 1 || n > 20) {
      throw new Error('DELEGATION_MAX_CONCURRENT_PER_USER must be an integer between 1 and 20');
    }
    maxConcurrentPerUser = n;
  }
  return {
    ...(backstageBaseUrl ? { backstageBaseUrl } : {}),
    ...(backstageAuthUrl ? { backstageAuthUrl } : {}),
    resultPluginId,
    resultActionId,
    maxConcurrentPerUser,
  };
}

export type QuotaWorkflowClient = {
  signalWithStartRequest(args: {
    quotaWorkflowId: string;
    owner: string;
    maxConcurrent: number;
    delegationWorkflowId: string;
    taskQueue: string;
  }): Promise<void>;
  signalRelease(args: { quotaWorkflowId: string; delegationWorkflowId: string }): Promise<void>;
  signalCancel(args: { quotaWorkflowId: string; delegationWorkflowId: string }): Promise<void>;
};

export function createTemporalQuotaClient(client: Client): QuotaWorkflowClient {
  return {
    async signalWithStartRequest(args) {
      await client.workflow.signalWithStart('userQuotaWorkflow', {
        workflowId: args.quotaWorkflowId,
        taskQueue: args.taskQueue,
        args: [{ owner: args.owner, maxConcurrent: args.maxConcurrent }],
        signal: requestQuotaSlot,
        signalArgs: [
          {
            delegationWorkflowId: args.delegationWorkflowId,
            owner: args.owner,
            maxConcurrent: args.maxConcurrent,
          },
        ],
      });
    },
    async signalRelease(args) {
      try {
        await client.workflow.getHandle(args.quotaWorkflowId).signal(releaseQuotaSlot, {
          delegationWorkflowId: args.delegationWorkflowId,
        });
      } catch (error) {
        if (!isWorkflowNotFound(error)) throw error;
      }
    },
    async signalCancel(args) {
      try {
        await client.workflow.getHandle(args.quotaWorkflowId).signal(cancelQuotaRequest, {
          delegationWorkflowId: args.delegationWorkflowId,
        });
      } catch (error) {
        if (!isWorkflowNotFound(error)) throw error;
      }
    },
  };
}

function isWorkflowNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'WorkflowNotFoundError' || /not found/i.test(error.message);
}

export type AcceptDelegationAuthArgs = {
  runId: string;
  workflowId: string;
  verified: boolean;
  owner: string;
  /** JWE compact ciphertext containing the offline refresh token (never plaintext). */
  ticket?: string;
  maxTokens: number;
  ttlSeconds: number;
};

export type DeliverDelegationResultArgs = {
  runId: string;
  owner: string;
  delivery: DelegationResultDeliveryConfig;
  result: DelegationFinalResult;
};

export type DeliverDelegationResultOutput = {
  delivered: boolean;
  statusCode?: number;
  error?: string;
};

export type DelegationActivitiesDeps = {
  runStore?: RunStore;
  exchange?: TokenExchangeService;
  mcpCalls?: McpCallLogStore;
  mcpConfig?: McpGatewayConfig;
  quotaClient?: QuotaWorkflowClient;
  config?: DelegationOrchestratorConfig;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

export type DelegationActivities = ReturnType<typeof createDelegationActivities>;

export function createDelegationActivities(deps: DelegationActivitiesDeps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;

  return {
    /**
     * Validates an encrypted offline-token JWE ticket, stores only its ciphertext
     * on the run row with `offlineDelegation: true` so every downstream tool call
     * performs a fresh exchange and rotates the stored refresh token, and never
     * returns plaintext token material.
     */
    async acceptDelegationAuth(args: AcceptDelegationAuthArgs): Promise<{ accepted: boolean }> {
      const ticket = typeof args.ticket === 'string' && args.ticket.trim() ? args.ticket.trim() : undefined;
      if (!ticket || !deps.exchange || !deps.runStore) {
        return { accepted: false };
      }
      if (!args.verified || !args.owner.trim()) {
        return { accepted: false };
      }
      let opened;
      try {
        opened = decryptTicket(deps.exchange.config.key, ticket);
      } catch (error) {
        if (error instanceof TicketError) {
          return { accepted: false };
        }
        return { accepted: false };
      }
      if (opened.header.workflowId !== args.workflowId) return { accepted: false };
      if (opened.header.requestedBy !== args.owner) return { accepted: false };
      if (opened.header.exp * 1000 <= now()) return { accepted: false };
      if (!opened.payload.refreshToken) return { accepted: false };

      await deps.runStore.register({
        runId: args.runId,
        trigger: opened.header.trigger,
        initiator: args.owner,
        verified: true,
        upstreams: deps.mcpConfig ? resolveRunUpstreams(deps.mcpConfig, true) : [],
        maxTokens: args.maxTokens,
        ttlMs: args.ttlSeconds * 1000,
      });
      await deps.runStore.lockRun(args.runId, async record => {
        if (!record) return { result: false };
        return {
          result: true,
          update: {
            trigger: opened.header.trigger,
            extra: {
              ...record.extra,
              ticket,
              offlineDelegation: true,
            },
          },
        };
      });
      return { accepted: true };
    },

    /**
     * Actively revokes the latest rotated offline refresh token at the IdP and
     * wipes the encrypted ticket and in-memory secrets from the orchestrator.
     */
    async revokeDelegationAuth(args: { runId: string }): Promise<{ revoked: boolean }> {
      if (!deps.exchange) return { revoked: false };
      await deps.exchange.forgetRun(args.runId, { revoke: true });
      return { revoked: true };
    },

    /** Returns the number of counted MCP tool calls executed by a run (including MCP `isError: true`). */
    async runToolCallCount(args: { runId: string }): Promise<{ calls: number; bytes: number }> {
      if (!deps.mcpCalls) return { calls: 0, bytes: 0 };
      return deps.mcpCalls.usage(args.runId);
    },

    /**
     * Delivers the finalized delegation result to the owner's conversation via
     * Backstage's actions invoke API using a freshly exchanged user token.
     * Verifies both the run's verified initiator and the exchanged token's `sub`
     * match `args.owner` so results are never delivered to another user.
     */
    async deliverDelegationResult(args: DeliverDelegationResultArgs): Promise<DeliverDelegationResultOutput> {
      const cfg = deps.config ?? parseDelegationConfig();
      const owner = args.owner.trim();
      if (!owner) {
        throw ApplicationFailure.nonRetryable('delegation owner is required for result delivery', 'DelegationOwnerMismatch');
      }
      if (args.result.owner !== owner) {
        throw ApplicationFailure.nonRetryable(
          'result payload owner does not match delegation owner',
          'DelegationOwnerMismatch',
        );
      }
      if (deps.runStore) {
        const record = await deps.runStore.find(args.runId, { includeExpired: true });
        if (record && (!record.verified || record.initiator !== owner)) {
          throw ApplicationFailure.nonRetryable(
            'verified run owner does not match delegation owner',
            'DelegationOwnerMismatch',
          );
        }
      }

      const baseUrl = (args.delivery.backstageBaseUrl ?? cfg.backstageBaseUrl)?.replace(/\/+$/, '');
      const authUrl =
        args.delivery.backstageAuthUrl ??
        cfg.backstageAuthUrl ??
        (baseUrl ? `${baseUrl}/api/auth/keycloak-bearer/refresh` : undefined);

      if (!baseUrl) {
        throw ApplicationFailure.nonRetryable(
          'DELEGATION_BACKSTAGE_BASE_URL is not configured for result delivery',
          'ResultDeliveryNotConfigured',
        );
      }
      if (!deps.exchange || !authUrl) {
        throw ApplicationFailure.nonRetryable(
          'token exchange is not configured for delegation result delivery',
          'ResultDeliveryAuthNotConfigured',
        );
      }

      const exchanged = await deps.exchange.exchangeBackstageToken(args.runId, authUrl, { freshPerCall: true });
      if (!exchanged.ok) {
        if (exchanged.reason === 'no-auth' || exchanged.reason === 'reauth') {
          throw ApplicationFailure.nonRetryable(exchanged.message, 'DelegationAuthUnavailable');
        }
        throw new Error(exchanged.message);
      }

      const tokenSub = readJwtSub(exchanged.token);
      if (tokenSub && tokenSub !== owner) {
        throw ApplicationFailure.nonRetryable(
          `exchanged user token subject "${tokenSub}" does not match delegation owner "${owner}"`,
          'DelegationOwnerMismatch',
        );
      }

      const pluginId = args.delivery.pluginId?.trim() || cfg.resultPluginId;
      const actionId = args.delivery.actionId?.trim() || cfg.resultActionId;
      const invokeUrl = `${baseUrl}/api/${encodeURIComponent(pluginId)}/.backstage/actions/v1/actions/${encodeURIComponent(actionId)}/invoke`;

      const response = await fetchImpl(invokeUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${exchanged.token}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          input: {
            delegationId: args.result.delegationId,
            owner,
            conversationId: args.delivery.conversationId,
            status: args.result.status,
            summary: args.result.summary,
            ...(args.result.reason ? { reason: args.result.reason } : {}),
            ...(args.result.workspaceId ? { workspaceId: args.result.workspaceId } : {}),
            usedTokens: args.result.usedTokens,
            toolCalls: args.result.toolCalls,
            executionMs: args.result.executionMs,
            circuitBreakerTripped: args.result.circuitBreakerTripped,
            ...(args.result.lostWorktreeStepId ? { lostWorktreeStepId: args.result.lostWorktreeStepId } : {}),
            steps: args.result.steps,
          },
        }),
        signal: AbortSignal.timeout(RESULT_DELIVERY_TIMEOUT_MS),
      });

      if (!response.ok) {
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          throw ApplicationFailure.nonRetryable(
            `result delivery rejected with HTTP ${response.status}`,
            'ResultDeliveryRejected',
          );
        }
        throw new Error(`result delivery failed with HTTP ${response.status}`);
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        body = undefined;
      }
      if (body && typeof body === 'object' && (body as { isError?: unknown }).isError === true) {
        throw ApplicationFailure.nonRetryable('result delivery action returned isError=true', 'ResultDeliveryError');
      }

      return { delivered: true, statusCode: response.status };
    },

    async requestQuotaSlot(args: {
      quotaWorkflowId: string;
      owner: string;
      maxConcurrent?: number;
      delegationWorkflowId: string;
      taskQueue: string;
    }): Promise<void> {
      if (!deps.quotaClient) {
        throw ApplicationFailure.nonRetryable('quota workflow client is not configured', 'QuotaClientNotConfigured');
      }
      const cfg = deps.config ?? parseDelegationConfig();
      await deps.quotaClient.signalWithStartRequest({
        quotaWorkflowId: args.quotaWorkflowId,
        owner: args.owner,
        maxConcurrent: args.maxConcurrent ?? cfg.maxConcurrentPerUser,
        delegationWorkflowId: args.delegationWorkflowId,
        taskQueue: args.taskQueue,
      });
    },

    async releaseQuotaSlot(args: { quotaWorkflowId: string; delegationWorkflowId: string }): Promise<void> {
      if (!deps.quotaClient) return;
      await deps.quotaClient.signalRelease(args);
    },

    async cancelQuotaRequest(args: { quotaWorkflowId: string; delegationWorkflowId: string }): Promise<void> {
      if (!deps.quotaClient) return;
      await deps.quotaClient.signalCancel(args);
    },
  };
}
