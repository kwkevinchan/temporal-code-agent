import { ApplicationFailure } from '@temporalio/activity';
import { overridesBackstageUrl } from '../../domain/delegation/plan';
import type { DelegationFinalResult, DelegationResultDeliveryConfig } from '../../domain/delegation/types';
import type { RunStore } from '../../domain/ledger/ports';
import { hasOtherOwner } from '../../domain/ledger/rules';
import { isRecord } from '../../domain/shared/record';
import type {
  DeliverDelegationResultArgs,
  DeliverDelegationResultOutput,
} from '../../usecases/ports/orchestratorActivities';
import { defaultBackstageAuthUrl, type DelegationOrchestratorConfig } from '../env-config/delegationEnv';
import { readJwtSub } from '../token-exchange/ticket';
import type { TokenExchangeService } from '../token-exchange/tokenExchangeService';

export const RESULT_DELIVERY_TIMEOUT_MS = 15_000;

export type DeliverResultDeps = {
  config: DelegationOrchestratorConfig;
  fetchImpl: typeof fetch;
  exchange?: TokenExchangeService;
  runStore?: RunStore;
};

/**
 * Delivers the finalized delegation result to the owner's conversation via
 * Backstage's actions invoke API using a freshly exchanged user token.
 * Target URLs come strictly from orchestrator configuration — workflow input
 * cannot override them. Verifies both the run's verified initiator and the
 * exchanged token's `sub` match `args.owner`.
 */
export async function deliverResult(
  { config, exchange, fetchImpl, runStore }: DeliverResultDeps,
  { runId, delivery, result, ...args }: DeliverDelegationResultArgs,
): Promise<DeliverDelegationResultOutput> {
  if (delivery && overridesBackstageUrl(delivery)) {
    throw refuse(
      'resultDelivery cannot override orchestrator backstageBaseUrl or backstageAuthUrl',
      'ResultDeliveryOverrideForbidden',
    );
  }
  const owner = args.owner.trim();
  if (!owner) throw refuseOwner('delegation owner is required for result delivery');
  if (result.owner !== owner) throw refuseOwner('result payload owner does not match delegation owner');
  if (hasOtherOwner(await runStore?.find(runId, { includeExpired: true }), owner)) {
    throw refuseOwner('verified run owner does not match delegation owner');
  }

  const baseUrl = config.backstageBaseUrl?.replace(/\/+$/, '');
  if (!baseUrl) {
    throw refuse(
      'DELEGATION_BACKSTAGE_BASE_URL is not configured for result delivery',
      'ResultDeliveryNotConfigured',
    );
  }
  const authUrl = config.backstageAuthUrl ?? defaultBackstageAuthUrl(baseUrl);
  if (!exchange || !authUrl) {
    throw refuse(
      'token exchange is not configured for delegation result delivery',
      'ResultDeliveryAuthNotConfigured',
    );
  }
  const token = await exchangeOwnerToken(exchange, { runId, authUrl, owner });
  const pluginId = encodeURIComponent(delivery.pluginId?.trim() || config.resultPluginId);
  const actionId = encodeURIComponent(delivery.actionId?.trim() || config.resultActionId);
  const response = await fetchImpl(`${baseUrl}/api/${pluginId}/.backstage/actions/v1/actions/${actionId}/invoke`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ input: actionInput(owner, delivery, result) }),
    signal: AbortSignal.timeout(RESULT_DELIVERY_TIMEOUT_MS),
  });
  await checkAccepted(response);
  return { delivered: true, statusCode: response.status };
}

function refuse(message: string, type: string): ApplicationFailure {
  return ApplicationFailure.nonRetryable(message, type);
}

function refuseOwner(message: string): ApplicationFailure {
  return refuse(message, 'DelegationOwnerMismatch');
}

/** A fresh Backstage token that really belongs to the owner. */
async function exchangeOwnerToken(
  exchange: TokenExchangeService,
  { runId, authUrl, owner }: { runId: string; authUrl: string; owner: string },
): Promise<string> {
  const exchanged = await exchange.exchangeBackstageToken(runId, authUrl, { freshPerCall: true });
  if (!exchanged.ok) {
    if (exchanged.reason === 'temporary') throw new Error(exchanged.message);
    throw refuse(exchanged.message, 'DelegationAuthUnavailable');
  }
  const subject = readJwtSub(exchanged.token);
  if (!subject || subject !== owner) {
    throw refuseOwner(`exchanged user token subject "${subject ?? ''}" does not match delegation owner "${owner}"`);
  }
  return exchanged.token;
}

function actionInput(owner: string, { conversationId }: DelegationResultDeliveryConfig, result: DelegationFinalResult) {
  const { reason, workspaceId, lostWorktreeStepId } = result;
  return {
    delegationId: result.delegationId,
    owner,
    conversationId,
    status: result.status,
    summary: result.summary,
    ...(reason ? { reason } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    usedTokens: result.usedTokens,
    toolCalls: result.toolCalls,
    executionMs: result.executionMs,
    circuitBreakerTripped: result.circuitBreakerTripped,
    ...(lostWorktreeStepId ? { lostWorktreeStepId } : {}),
    steps: result.steps,
  };
}

/** A plain error is retried. A refusal that a retry cannot fix is not. */
async function checkAccepted(response: Response): Promise<void> {
  const { ok, status } = response;
  if ([401, 403, 404].includes(status)) {
    throw refuse(`result delivery rejected with HTTP ${status}`, 'ResultDeliveryRejected');
  }
  if (!ok) throw new Error(`result delivery failed with HTTP ${status}`);
  const body: unknown = await response.json().catch(() => undefined);
  if (isRecord(body) && body.isError === true) {
    throw refuse('result delivery action returned isError=true', 'ResultDeliveryError');
  }
}
