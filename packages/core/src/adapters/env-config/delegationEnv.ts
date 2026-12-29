import {
  DEFAULT_MAX_CONCURRENT_PER_USER,
  UNLIMITED,
  type BudgetValue,
  type DelegationCeilings,
} from '../../domain/delegation/types';

export const DEFAULT_DELEGATION_RESULT_PLUGIN_ID = 'ai-chat';
export const DEFAULT_DELEGATION_RESULT_ACTION_ID = 'deliver-delegation-result';

export type DelegationOrchestratorConfig = {
  backstageBaseUrl?: string;
  backstageAuthUrl?: string;
  resultPluginId: string;
  resultActionId: string;
  maxConcurrentPerUser: number;
};

export function parseDelegationConfig(env: NodeJS.ProcessEnv = process.env): DelegationOrchestratorConfig {
  const backstageBaseUrl = parseOptionalHttpUrl(env.DELEGATION_BACKSTAGE_BASE_URL, 'DELEGATION_BACKSTAGE_BASE_URL');
  const backstageAuthUrl =
    parseOptionalHttpUrl(env.DELEGATION_BACKSTAGE_AUTH_URL, 'DELEGATION_BACKSTAGE_AUTH_URL') ??
    (backstageBaseUrl && defaultBackstageAuthUrl(backstageBaseUrl));
  return {
    ...(backstageBaseUrl ? { backstageBaseUrl } : {}),
    ...(backstageAuthUrl ? { backstageAuthUrl } : {}),
    resultPluginId: env.DELEGATION_RESULT_PLUGIN_ID?.trim() || DEFAULT_DELEGATION_RESULT_PLUGIN_ID,
    resultActionId: env.DELEGATION_RESULT_ACTION_ID?.trim() || DEFAULT_DELEGATION_RESULT_ACTION_ID,
    maxConcurrentPerUser: parseMaxConcurrent(env.DELEGATION_MAX_CONCURRENT_PER_USER),
  };
}

/** The configured budget ceilings, or undefined when all of them have their default. */
export function parseDelegationCeilings(env: NodeJS.ProcessEnv = process.env): DelegationCeilings | undefined {
  const maxSteps = parseBudget(env.DELEGATION_MAX_STEPS, 'DELEGATION_MAX_STEPS');
  const maxToolCalls = parseBudget(env.DELEGATION_MAX_TOOL_CALLS, 'DELEGATION_MAX_TOOL_CALLS');
  const maxTokens = parseBudget(env.DELEGATION_MAX_TOKENS, 'DELEGATION_MAX_TOKENS');
  const maxSeconds = parseBudget(env.DELEGATION_MAX_EXECUTION_SECONDS, 'DELEGATION_MAX_EXECUTION_SECONDS');
  const ceilings: DelegationCeilings = {
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(maxToolCalls !== undefined ? { maxToolCalls } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(maxSeconds !== undefined ? { maxExecutionMs: maxSeconds === UNLIMITED ? UNLIMITED : maxSeconds * 1000 } : {}),
  };
  return Object.keys(ceilings).length > 0 ? ceilings : undefined;
}

/**
 * The token limit of one attempt of a code agent run, in the format of `DELEGATION_MAX_TOKENS`.
 * Undefined when the setting is unset, so the default applies.
 */
export function parseCodeAgentMaxTokensPerAttempt(env: NodeJS.ProcessEnv = process.env): BudgetValue | undefined {
  return parseBudget(env.CODE_AGENT_MAX_TOKENS_PER_ATTEMPT, 'CODE_AGENT_MAX_TOKENS_PER_ATTEMPT');
}

function parseBudget(value: string | undefined, name: string): BudgetValue | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  if (raw === UNLIMITED) return UNLIMITED;
  const count = Number(raw);
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error(`${name} must be a positive integer or "${UNLIMITED}"`);
  }
  return count;
}

export function defaultBackstageAuthUrl(baseUrl: string): string {
  return `${baseUrl}/api/auth/keycloak-bearer/refresh`;
}

function parseMaxConcurrent(raw: string | undefined): number {
  if (!raw?.trim()) return DEFAULT_MAX_CONCURRENT_PER_USER;
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 1 || value > 20) {
    throw new Error('DELEGATION_MAX_CONCURRENT_PER_USER must be an integer between 1 and 20');
  }
  return value;
}

function parseOptionalHttpUrl(raw: string | undefined, name: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (!URL.canParse(trimmed) || !/^https?:$/.test(new URL(trimmed).protocol)) {
    throw new Error(`${name} must be an http(s) URL`);
  }
  return trimmed.replace(/\/+$/, '');
}
