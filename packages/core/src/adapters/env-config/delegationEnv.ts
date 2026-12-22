import { DEFAULT_MAX_CONCURRENT_PER_USER } from '../../domain/delegation/types';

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
