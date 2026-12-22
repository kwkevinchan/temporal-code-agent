import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ApplicationFailure } from '@temporalio/activity';
import type { Client } from '@temporalio/client';
import {
  addStep,
  cancelQuotaRequest,
  DELEGATION_WORKFLOW_TYPE,
  DEFAULT_MAX_CONCURRENT_PER_USER,
  releaseQuotaSlot,
  requestQuotaSlot,
  type AddStepResult,
  type DelegationFinalResult,
  type DelegationResultDeliveryConfig,
  type DelegationStep,
  type DelegationTarget,
} from '../delegationTypes';
import type { VerifiedGrant, VerifyGrantInput } from '../usecases/ports/grantVerifier';
import { resolveRunUpstreams, type McpGatewayConfig } from './mcp/config';
import { decryptTicket, encryptTicket, readJwtSub, TicketError } from './mcp/ticket';
import type { TokenExchangeService } from './mcp/tokenExchange';
import { MemoryJtiStore } from '../adapters/store-memory/memoryStores';
import type { JtiStore, McpCallLogStore, RunStore } from '../domain/ledger/ports';

export const DEFAULT_DELEGATION_RESULT_PLUGIN_ID = 'ai-chat';
export const DEFAULT_DELEGATION_RESULT_ACTION_ID = 'deliver-delegation-result';
export const RESULT_DELIVERY_TIMEOUT_MS = 15_000;
export const INTERNAL_CHILD_GRANT_PREFIX = 'internal-child-v1.';
const INTERNAL_CHILD_GRANT_TTL_SECONDS = 300;
const CHILD_TICKET_TTL_SECONDS = 300;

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

export type InternalChildGrantClaims = {
  jti: string;
  parentRunId: string;
  workflowId: string;
  requestedBy: string;
  approvedBy: string;
  exp: number;
};

export function mintInternalChildGrant(
  secret: Buffer,
  args: {
    parentRunId: string;
    childWorkflowId: string;
    owner: string;
    approvedBy?: string;
    nowMs?: number;
  },
): string {
  const nowSec = Math.floor((args.nowMs ?? Date.now()) / 1000);
  const claims: InternalChildGrantClaims = {
    jti: `child-${randomBytes(16).toString('hex')}`,
    parentRunId: args.parentRunId,
    workflowId: args.childWorkflowId,
    requestedBy: args.owner,
    approvedBy: args.approvedBy?.trim() || args.owner,
    exp: nowSec + INTERNAL_CHILD_GRANT_TTL_SECONDS,
  };
  const encoded = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${INTERNAL_CHILD_GRANT_PREFIX}${encoded}.${sig}`;
}

export async function verifyInternalChildGrant(
  secret: Buffer,
  input: VerifyGrantInput,
  options: { jtiStore: JtiStore; now?: () => number },
): Promise<VerifiedGrant> {
  const token = input.grant ?? '';
  if (!token.startsWith(INTERNAL_CHILD_GRANT_PREFIX)) {
    throw ApplicationFailure.nonRetryable('grant: invalid internal child prefix', 'InvalidGrant');
  }
  const rest = token.slice(INTERNAL_CHILD_GRANT_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0 || dot === rest.length - 1) {
    throw ApplicationFailure.nonRetryable('grant: malformed internal child grant', 'InvalidGrant');
  }
  const encoded = rest.slice(0, dot);
  const sigPart = rest.slice(dot + 1);
  const expected = createHmac('sha256', secret).update(encoded).digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(sigPart, 'base64url');
  } catch {
    throw ApplicationFailure.nonRetryable('grant: invalid internal child signature', 'InvalidGrant');
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw ApplicationFailure.nonRetryable('grant: invalid internal child signature', 'InvalidGrant');
  }
  let claims: InternalChildGrantClaims;
  try {
    claims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as InternalChildGrantClaims;
  } catch {
    throw ApplicationFailure.nonRetryable('grant: invalid internal child payload', 'InvalidGrant');
  }
  if (
    typeof claims.jti !== 'string' ||
    !claims.jti ||
    typeof claims.workflowId !== 'string' ||
    typeof claims.requestedBy !== 'string' ||
    !claims.requestedBy ||
    typeof claims.exp !== 'number' ||
    !Number.isFinite(claims.exp)
  ) {
    throw ApplicationFailure.nonRetryable('grant: incomplete internal child claims', 'InvalidGrant');
  }
  if (claims.workflowId !== input.workflowId) {
    throw ApplicationFailure.nonRetryable('grant: child workflowId mismatch', 'InvalidGrant');
  }
  const nowMs = options.now?.() ?? Date.now();
  const expiresAtMs = claims.exp * 1000;
  if (expiresAtMs <= nowMs) {
    throw ApplicationFailure.nonRetryable('grant: internal child grant expired', 'InvalidGrant');
  }
  const runKey = `${input.workflowId}/${input.runId}`;
  const accepted = await options.jtiStore.consume(claims.jti, expiresAtMs, runKey);
  if (!accepted) {
    throw ApplicationFailure.nonRetryable('grant: replay', 'InvalidGrant');
  }
  return {
    verified: true,
    jti: claims.jti,
    requestedBy: claims.requestedBy,
    approvedBy: claims.approvedBy || claims.requestedBy,
    expiresAt: new Date(expiresAtMs).toISOString(),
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
  isWorkflowRunning?(workflowId: string): Promise<boolean>;
  executeAddStep?(args: { workflowId: string; step: DelegationStep; addedBy?: string }): Promise<AddStepResult>;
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
    async isWorkflowRunning(workflowId) {
      try {
        const desc = await client.workflow.getHandle(workflowId).describe();
        return desc.status.name === 'RUNNING';
      } catch (error) {
        if (isWorkflowNotFound(error)) return false;
        throw error;
      }
    },
    async executeAddStep(args) {
      return client.workflow.getHandle(args.workflowId).executeUpdate(addStep, {
        args: [{ step: args.step, ...(args.addedBy ? { addedBy: args.addedBy } : {}) }],
      });
    },
  };
}

function isWorkflowNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'WorkflowNotFoundError' || /not found/i.test(error.message);
}

export class DelegationStepRequestError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'DelegationStepRequestError';
  }
}

export type DelegationAddStepHandler = (runId: string, step: unknown) => Promise<AddStepResult>;

export type DelegationTargetResolver = (
  entityRef: string,
) => Promise<DelegationTarget | undefined> | DelegationTarget | undefined;

function readConfirmedTargets(extra: Record<string, unknown>): Record<string, DelegationTarget> {
  const raw = extra.delegationAllowedTargets;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as Record<string, DelegationTarget>;
}

/**
 * Orchestrator-side handler used by sandboxed agents (via MCP `delegation_add_step`
 * or `POST /delegation/steps` authenticated by a live run key) to submit a
 * self-added step to the parent `delegationWorkflow`'s `addStep` Update.
 *
 * For `kind: "workflow"` steps, the caller resolves `target` strictly from the
 * confirmed plan's `entityRef -> DelegationTarget` map (or an optional catalog
 * resolver), never trusting arbitrary agent-supplied targets and never allowing
 * `delegationWorkflow` as a nested target. Workflow-level rules (10-step cap,
 * required DoD/entityRef, frozen deny list) remain enforced by the Update validator.
 */
export function createDelegationAddStepHandler(deps: {
  runStore: RunStore;
  quotaClient: QuotaWorkflowClient;
  resolveTarget?: DelegationTargetResolver;
}): DelegationAddStepHandler {
  return async (runId, rawStep) => {
    if (!deps.quotaClient.executeAddStep) {
      throw new DelegationStepRequestError(
        'delegation addStep client is not configured',
        503,
        'AddStepNotConfigured',
      );
    }
    const record = await deps.runStore.find(runId, { includeExpired: true });
    const workflowId =
      record && typeof record.extra.delegationWorkflowId === 'string' && record.extra.delegationWorkflowId.trim()
        ? record.extra.delegationWorkflowId.trim()
        : undefined;
    if (!workflowId) {
      throw new DelegationStepRequestError(
        'run is not associated with an active delegation workflow',
        403,
        'NotADelegationRun',
      );
    }
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) {
      throw new DelegationStepRequestError('step must be an object', 400, 'InvalidStep');
    }

    const stepRecord: Record<string, unknown> = { ...(rawStep as Record<string, unknown>) };
    if (stepRecord.kind === 'workflow') {
      const entityRef = typeof stepRecord.entityRef === 'string' ? stepRecord.entityRef.trim() : '';
      if (!entityRef) {
        throw new DelegationStepRequestError('workflow step requires a non-empty entityRef', 400, 'InvalidStep');
      }
      const suppliedTarget =
        stepRecord.target && typeof stepRecord.target === 'object' && !Array.isArray(stepRecord.target)
          ? (stepRecord.target as Record<string, unknown>)
          : undefined;
      if (typeof suppliedTarget?.workflowType === 'string' && suppliedTarget.workflowType.trim() === DELEGATION_WORKFLOW_TYPE) {
        throw new DelegationStepRequestError(
          'self-added workflow steps cannot target delegationWorkflow',
          400,
          'NestedDelegationForbidden',
        );
      }

      const confirmedTargets = readConfirmedTargets(record?.extra ?? {});
      const keyLower = entityRef.toLowerCase();
      const resolvedTarget =
        confirmedTargets[keyLower] ??
        confirmedTargets[entityRef] ??
        (deps.resolveTarget ? await deps.resolveTarget(entityRef) : undefined);

      if (!resolvedTarget) {
        throw new DelegationStepRequestError(
          `workflow target for entity "${entityRef}" is not present in the confirmed plan or catalog`,
          400,
          'UnapprovedWorkflowTarget',
        );
      }
      if (resolvedTarget.workflowType.trim() === DELEGATION_WORKFLOW_TYPE) {
        throw new DelegationStepRequestError(
          'self-added workflow steps cannot target delegationWorkflow',
          400,
          'NestedDelegationForbidden',
        );
      }
      if (suppliedTarget) {
        if (
          typeof suppliedTarget.workflowType === 'string' &&
          suppliedTarget.workflowType.trim() &&
          suppliedTarget.workflowType.trim() !== resolvedTarget.workflowType
        ) {
          throw new DelegationStepRequestError(
            `agent-supplied target workflowType "${suppliedTarget.workflowType.trim()}" does not match confirmed target for "${entityRef}"`,
            400,
            'TargetSpoofingForbidden',
          );
        }
        if (
          typeof suppliedTarget.taskQueue === 'string' &&
          suppliedTarget.taskQueue.trim() &&
          suppliedTarget.taskQueue.trim() !== resolvedTarget.taskQueue
        ) {
          throw new DelegationStepRequestError(
            `agent-supplied target taskQueue "${suppliedTarget.taskQueue.trim()}" does not match confirmed target for "${entityRef}"`,
            400,
            'TargetSpoofingForbidden',
          );
        }
        if (
          typeof suppliedTarget.entityRef === 'string' &&
          suppliedTarget.entityRef.trim() &&
          suppliedTarget.entityRef.trim().toLowerCase() !== resolvedTarget.entityRef.trim().toLowerCase()
        ) {
          throw new DelegationStepRequestError(
            `agent-supplied target entityRef "${suppliedTarget.entityRef.trim()}" does not match confirmed target for "${entityRef}"`,
            400,
            'TargetSpoofingForbidden',
          );
        }
      }
      // Always substitute the canonical confirmed/catalog target so agent cannot strip contract or escalate lease flags.
      stepRecord.entityRef = resolvedTarget.entityRef;
      stepRecord.target = { ...resolvedTarget };
    }

    try {
      return await deps.quotaClient.executeAddStep({
        workflowId,
        step: stepRecord as unknown as DelegationStep,
        addedBy: 'agent',
      });
    } catch (error) {
      const cause = (error as { cause?: { message?: string; type?: string } })?.cause;
      const message =
        typeof cause?.message === 'string' && cause.message
          ? cause.message
          : error instanceof Error
            ? error.message
            : String(error);
      const code = typeof cause?.type === 'string' && cause.type ? cause.type : 'AddStepRejected';
      throw new DelegationStepRequestError(message, 400, code);
    }
  };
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

export type PrepareChildDelegationArgs = {
  parentRunId: string;
  childWorkflowId: string;
  owner: string;
  approvedBy?: string;
  verified: boolean;
};

export type PrepareChildDelegationResult = {
  grant?: string;
  ticket?: string;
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
  jtiStore?: JtiStore;
  /** Shared secret for internal parent->child grants (falls back to TOKEN_EXCHANGE_KEY / ASYNC_TASK_GRANT_SECRET / ephemeral key). */
  internalGrantSecret?: Buffer;
  /** Process environment override used when resolving fallback secrets and configuration. */
  env?: NodeJS.ProcessEnv;
  config?: DelegationOrchestratorConfig;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

export function resolveInternalGrantSecret(deps: DelegationActivitiesDeps, env: NodeJS.ProcessEnv = process.env): Buffer {
  if (deps.internalGrantSecret && deps.internalGrantSecret.length >= 16) {
    return deps.internalGrantSecret;
  }
  if (deps.exchange) {
    return createHmac('sha256', deps.exchange.config.key).update('internal-child-grant-v1').digest();
  }
  const grantSecret = env.ASYNC_TASK_GRANT_SECRET?.trim();
  if (grantSecret) {
    return createHmac('sha256', Buffer.from(grantSecret, 'utf8')).update('internal-child-grant-v1').digest();
  }
  return randomBytes(32);
}

export type DelegationActivities = ReturnType<typeof createDelegationActivities>;

export function createDelegationActivities(deps: DelegationActivitiesDeps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const internalGrantSecret = resolveInternalGrantSecret(deps, deps.env ?? process.env);
  const jtiStore = deps.jtiStore ?? new MemoryJtiStore(now);

  return {
    /** Verifies an orchestrator-minted internal child grant (never exported as a public API). */
    _verifyInternalChildGrant(input: VerifyGrantInput): Promise<VerifiedGrant> {
      return verifyInternalChildGrant(internalGrantSecret, input, { jtiStore, now });
    },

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
              delegationWorkflowId: args.workflowId,
            },
          },
        };
      });
      return { accepted: true };
    },

    /**
     * Extends the run record TTL while a delegation is waiting (for example during
     * a 24h approval wait after 7h of quota queueing) so `extra.ticket` is not swept
     * before resuming, delivering results, or revoking the offline token.
     */
    async extendDelegationRunExpiry(args: { runId: string; ttlSeconds: number }): Promise<void> {
      if (!deps.runStore || !Number.isFinite(args.ttlSeconds) || args.ttlSeconds <= 0) return;
      await deps.runStore.extendExpiry(args.runId, Math.ceil(args.ttlSeconds * 1000));
    },

    /**
     * Mints a fresh single-use child-bound internal grant and (when the parent run
     * holds an encrypted ticket) re-encrypts a child-bound JWE ticket in orchestrator
     * memory so the parent's grant/ticket are never replayed or rejected by the child.
     */
    async prepareChildDelegation(args: PrepareChildDelegationArgs): Promise<PrepareChildDelegationResult> {
      if (!args.verified || !args.owner.trim() || !args.childWorkflowId.trim()) {
        return {};
      }
      const owner = args.owner.trim();
      const childWorkflowId = args.childWorkflowId.trim();
      if (deps.runStore) {
        const parent = await deps.runStore.find(args.parentRunId, { includeExpired: true });
        if (parent && (!parent.verified || parent.initiator !== owner)) {
          throw ApplicationFailure.nonRetryable(
            'parent run owner does not match child delegation owner',
            'DelegationOwnerMismatch',
          );
        }
      }
      const grant = mintInternalChildGrant(internalGrantSecret, {
        parentRunId: args.parentRunId,
        childWorkflowId,
        owner,
        approvedBy: args.approvedBy,
        nowMs: now(),
      });
      let childTicket: string | undefined;
      if (deps.exchange && deps.runStore) {
        const parent = await deps.runStore.find(args.parentRunId, { includeExpired: true });
        const rawTicket = typeof parent?.extra.ticket === 'string' ? parent.extra.ticket : undefined;
        if (rawTicket) {
          try {
            const opened = decryptTicket(deps.exchange.config.key, rawTicket);
            if (opened.header.requestedBy === owner && opened.payload.refreshToken) {
              childTicket = encryptTicket(
                deps.exchange.config.key,
                {
                  alg: 'dir',
                  enc: 'A256GCM',
                  workflowId: childWorkflowId,
                  requestedBy: owner,
                  trigger: opened.header.trigger,
                  exp: Math.floor(now() / 1000) + CHILD_TICKET_TTL_SECONDS,
                },
                opened.payload,
              );
            }
          } catch {
            // If ticket cannot be decrypted, omit child ticket; child still has verified owner grant.
          }
        }
      }
      return {
        grant,
        ...(childTicket ? { ticket: childTicket } : {}),
      };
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
     * Target URLs come strictly from orchestrator configuration — workflow input
     * cannot override them. Verifies both the run's verified initiator and the
     * exchanged token's `sub` match `args.owner`.
     */
    async deliverDelegationResult(args: DeliverDelegationResultArgs): Promise<DeliverDelegationResultOutput> {
      const deliveryRaw = args.delivery as Record<string, unknown>;
      if (
        deliveryRaw &&
        typeof deliveryRaw === 'object' &&
        (deliveryRaw.backstageBaseUrl !== undefined || deliveryRaw.backstageAuthUrl !== undefined)
      ) {
        throw ApplicationFailure.nonRetryable(
          'resultDelivery cannot override orchestrator backstageBaseUrl or backstageAuthUrl',
          'ResultDeliveryOverrideForbidden',
        );
      }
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

      const baseUrl = cfg.backstageBaseUrl?.replace(/\/+$/, '');
      const authUrl = cfg.backstageAuthUrl ?? (baseUrl ? `${baseUrl}/api/auth/keycloak-bearer/refresh` : undefined);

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
      if (!tokenSub || tokenSub !== owner) {
        throw ApplicationFailure.nonRetryable(
          `exchanged user token subject "${tokenSub ?? ''}" does not match delegation owner "${owner}"`,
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

    /** Checks whether a tracked active delegation workflow is still RUNNING (used by userQuotaWorkflow liveness sweeps). */
    async isWorkflowRunning(args: { workflowId: string }): Promise<{ running: boolean }> {
      if (!deps.quotaClient?.isWorkflowRunning) {
        return { running: true };
      }
      const running = await deps.quotaClient.isWorkflowRunning(args.workflowId);
      return { running };
    },
  };
}
