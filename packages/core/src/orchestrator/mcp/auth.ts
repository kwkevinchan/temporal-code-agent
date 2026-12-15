import type { RunTrigger } from './runContext';
import {
  tokenExchangeEnabled,
  type TokenExchangeService,
} from './tokenExchange';

export { tokenExchangeEnabled };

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

export type AuthHeadersResult =
  | { ok: true; headers: Record<string, string> }
  | { ok: false; message: string };

export interface UpstreamAuthProvider {
  readonly type: McpAuthConfig['type'];
  /** Auth types that act as the run's initiator cannot serve runs without a user identity. */
  readonly needsUser: boolean;
  /**
   * False when this upstream cannot be called yet (the second token exchange).
   * Callers return the not-supported error and do not ask for headers.
   */
  readonly supported: boolean;
  headers(ctx: McpRunAuthContext): Promise<AuthHeadersResult>;
  secrets(): readonly string[];
}

export type StaticAuthConfig = { type: 'static'; tokenEnv: string };
export type NoneAuthConfig = { type: 'none' };
/**
 * Exchange the run's user access token for this upstream's audience (RFC 8693).
 * When `twoStageExchange` is `true`, the exchanged Keycloak token is exchanged
 * a second time against Backstage's `keycloak-bearer` proxy auth provider
 * (`/api/auth/keycloak-bearer/refresh`) for a Backstage user identity token.
 */
export type TokenExchangeAuthConfig = {
  type: 'token-exchange';
  audience: string;
  scope?: string;
  /**
   * Exchange the run's Keycloak token a second time for a Backstage user token
   * (Backstage `keycloak-bearer` provider).
   */
  twoStageExchange?: boolean;
  /**
   * Optional override for the Backstage `keycloak-bearer` refresh URL
   * (defaults to `${new URL(upstream.url).origin}/api/auth/keycloak-bearer/refresh`).
   */
  backstageAuthUrl?: string;
};
export type McpAuthConfig = StaticAuthConfig | NoneAuthConfig | TokenExchangeAuthConfig;

/** True for auth types that act as the run's initiator (only `token-exchange` today). */
export function authNeedsUser(auth: McpAuthConfig): boolean {
  return auth.type === 'token-exchange';
}

export function createAuthProvider(
  auth: McpAuthConfig,
  env: NodeJS.ProcessEnv,
  options: {
    exchange?: TokenExchangeService;
    upstreamName?: string;
    upstreamUrl?: string;
  } = {},
): UpstreamAuthProvider {
  const exchange = options.exchange;
  if (auth.type === 'none') {
    return { type: 'none', needsUser: false, supported: true, headers: async () => ({ ok: true, headers: {} }), secrets: () => [] };
  }
  if (auth.type === 'token-exchange') {
    if (!exchange) {
      throw new Error(
        'auth type token-exchange requires TOKEN_EXCHANGE_KEY, a token endpoint, TOKEN_EXCHANGE_CLIENT_ID, and TOKEN_EXCHANGE_CLIENT_SECRET when TOKEN_EXCHANGE_ENABLED=true',
      );
    }
    const backstageAuthUrl = auth.twoStageExchange
      ? auth.backstageAuthUrl ??
        (options.upstreamUrl
          ? `${new URL(options.upstreamUrl).origin}/api/auth/keycloak-bearer/refresh`
          : undefined)
      : undefined;
    if (auth.twoStageExchange && !backstageAuthUrl) {
      throw new Error(
        'twoStageExchange requires backstageAuthUrl or an upstream URL to derive /api/auth/keycloak-bearer/refresh',
      );
    }
    return {
      type: 'token-exchange',
      needsUser: true,
      supported: true,
      headers: ctx =>
        exchange.authorizationHeader(ctx.runId, {
          name: options.upstreamName ?? 'upstream',
          audience: auth.audience,
          ...(auth.scope ? { scope: auth.scope } : {}),
          ...(auth.twoStageExchange ? { twoStageExchange: true, backstageAuthUrl } : {}),
        }),
      secrets: () => exchange.secrets(),
    };
  }
  const token = env[auth.tokenEnv] ?? '';
  if (!token.trim()) {
    throw new Error(`MCP auth tokenEnv ${auth.tokenEnv} is empty`);
  }
  return {
    type: 'static',
    needsUser: false,
    supported: true,
    headers: async () => ({ ok: true, headers: { Authorization: `Bearer ${token}` } }),
    secrets: () => [token],
  };
}
