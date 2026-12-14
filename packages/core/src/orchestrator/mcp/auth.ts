import type { RunTrigger } from './runContext';

/**
 * One upstream's caller identity. `headers` receives the run context so the
 * token-exchange provider can use runId and initiator. `static` and `none`
 * do not. `secrets` is for redaction only. Never log it.
 */
export type McpRunAuthContext = {
  runId: string;
  initiator: string | null;
  verified: boolean;
  trigger: RunTrigger;
};

export interface UpstreamAuthProvider {
  readonly type: McpAuthConfig['type'];
  /** Auth types that act as the run's initiator cannot serve runs without a user identity. */
  readonly needsUser: boolean;
  /** Undefined when this auth type cannot be used yet. */
  headers(ctx: McpRunAuthContext): Record<string, string> | undefined;
  secrets(): readonly string[];
}

export type StaticAuthConfig = { type: 'static'; tokenEnv: string };
export type NoneAuthConfig = { type: 'none' };
/**
 * Parsed so access rules and errors can name it. The provider is not
 * implemented yet: calls return "not supported yet".
 */
export type TokenExchangeAuthConfig = {
  type: 'token-exchange';
  audience: string;
  scope?: string;
  /**
   * Exchange the run's Keycloak token a second time for a Backstage user token
   * (Backstage keycloak-bearer provider). Parsed and validated only; the second
   * exchange is not implemented yet.
   */
  twoStageExchange?: boolean;
};
export type McpAuthConfig = StaticAuthConfig | NoneAuthConfig | TokenExchangeAuthConfig;

/** True for auth types that act as the run's initiator (only `token-exchange` today). */
export function authNeedsUser(auth: McpAuthConfig): boolean {
  return auth.type === 'token-exchange';
}

/**
 * Master switch for token exchange (`TOKEN_EXCHANGE_ENABLED`), off by default.
 * Only "true" and "false" are accepted.
 */
export function tokenExchangeEnabled(env: NodeJS.ProcessEnv): boolean {
  const raw = env.TOKEN_EXCHANGE_ENABLED?.trim();
  if (!raw || raw === 'false') return false;
  if (raw === 'true') return true;
  throw new Error(`TOKEN_EXCHANGE_ENABLED must be "true" or "false" (got ${JSON.stringify(raw)})`);
}

export function createAuthProvider(auth: McpAuthConfig, env: NodeJS.ProcessEnv): UpstreamAuthProvider {
  if (auth.type === 'none') {
    return { type: 'none', needsUser: false, headers: () => ({}), secrets: () => [] };
  }
  if (auth.type === 'token-exchange') {
    // Extension point: the exchange provider plugs in here and uses ctx.runId / ctx.initiator.
    return { type: 'token-exchange', needsUser: true, headers: () => undefined, secrets: () => [] };
  }
  const token = env[auth.tokenEnv] ?? '';
  if (!token.trim()) {
    throw new Error(`MCP auth tokenEnv ${auth.tokenEnv} is empty`);
  }
  return {
    type: 'static',
    needsUser: false,
    headers: () => ({ Authorization: `Bearer ${token}` }),
    secrets: () => [token],
  };
}
