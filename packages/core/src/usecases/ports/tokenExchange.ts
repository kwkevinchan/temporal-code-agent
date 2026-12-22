import type { RunTrigger } from '../../domain/ledger/ports';

/** How a person started the run. A run without a user ticket is `automatic` instead. */
export type TicketTrigger = Exclude<RunTrigger, 'automatic'>;

export type UserTokenResult =
  | { ok: true; accessToken: string }
  | { ok: false; reason: 'no-auth' | 'reauth' | 'temporary' };

export type UpstreamTokenResult =
  | { ok: true; headers: Record<string, string> }
  | { ok: false; message: string };

export type ExchangeTarget = {
  name: string;
  audience: string;
  scope?: string;
  twoStageExchange?: boolean;
  backstageAuthUrl?: string;
};

/**
 * IdP-specific token exchange adapter contract. Implementations (such as
 * `@temporal-code-agent/auth-keycloak`) handle OAuth2 token refresh, RFC 8693
 * token exchange, optional second-stage Backstage `keycloak-bearer` exchange,
 * and optional token revocation.
 */
export interface TokenExchangeAdapter {
  /** Refreshes a user's refresh token for a fresh access token (and optional rotated refresh token). */
  refreshToken(refreshToken: string): Promise<{ accessToken: string; refreshToken?: string; expiresIn?: number }>;
  /** Exchanges a user access token for an upstream audience/scope. */
  exchangeToken(
    subjectToken: string,
    target: Pick<ExchangeTarget, 'audience' | 'scope'>,
  ): Promise<{ accessToken: string; expiresAt?: number }>;
  /** Optional second-stage exchange (for example Keycloak JWT -> Backstage user token). */
  exchangeSecondaryToken?(
    accessToken: string,
    endpointUrl: string,
  ): Promise<{ token: string; expiresAt?: number }>;
  /** Optional token revocation called when a run or delegation ends. */
  revokeToken?(refreshToken: string): Promise<void>;
  /** Static secrets (for example OAuth client secret) to include in redaction. */
  secrets?(): readonly string[];
}
