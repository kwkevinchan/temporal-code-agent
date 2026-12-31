import {
  loadCoreTokenExchangeConfig,
  TOKEN_REQUEST_TIMEOUT_MS,
  TokenRequestError,
  type ExchangeTarget,
  type TokenExchangeAdapter,
  type TokenExchangeConfig,
} from '@temporal-code-agent/core/tokenExchange';
import { readJwtExp } from '@temporal-code-agent/core/ticket';

export const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
export const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';

export type KeycloakTokenExchangeConfig = TokenExchangeConfig & {
  tokenUrl: string;
  revokeUrl?: string;
  clientId: string;
  clientSecret: string;
  /** Also revoke a refresh token that has no readable `typ`, such as an opaque token. */
  revokeOpaque: boolean;
};

function required(value: string | undefined, name: string): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) {
    throw new Error(`${name} is required when TOKEN_EXCHANGE_ENABLED=true`);
  }
  return trimmed;
}

function assertHttpUrl(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an http(s) URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} must be an http(s) URL`);
  }
  return url.toString().replace(/\/$/, '') === value.replace(/\/$/, '') ? value : url.toString();
}

/** `TOKEN_EXCHANGE_REVOKE_OPAQUE`, off by default. Only "true" and "false" are accepted. */
function readRevokeOpaque(env: NodeJS.ProcessEnv): boolean {
  const raw = env.TOKEN_EXCHANGE_REVOKE_OPAQUE?.trim();
  if (!raw || raw === 'false') return false;
  if (raw === 'true') return true;
  throw new Error(`TOKEN_EXCHANGE_REVOKE_OPAQUE must be "true" or "false" (got ${JSON.stringify(raw)})`);
}

function resolveTokenUrl(env: NodeJS.ProcessEnv): { tokenUrl: string; revokeUrl?: string } {
  const explicitRevoke = env.TOKEN_EXCHANGE_REVOKE_URL?.trim();
  const validatedRevoke = explicitRevoke ? assertHttpUrl(explicitRevoke, 'TOKEN_EXCHANGE_REVOKE_URL') : undefined;
  const direct = env.TOKEN_EXCHANGE_TOKEN_URL?.trim();
  if (direct) {
    const tokenUrl = assertHttpUrl(direct, 'TOKEN_EXCHANGE_TOKEN_URL');
    const trimmedTokenUrl = tokenUrl.replace(/\/$/, '');
    const derivedRevoke = trimmedTokenUrl.endsWith('/token')
      ? `${trimmedTokenUrl.slice(0, -'/token'.length)}/revoke`
      : undefined;
    const revokeUrl = validatedRevoke ?? derivedRevoke;
    return { tokenUrl, ...(revokeUrl ? { revokeUrl } : {}) };
  }
  const base = env.TOKEN_EXCHANGE_BASE_URL?.trim();
  const realm = env.TOKEN_EXCHANGE_REALM?.trim();
  if (!base || !realm) {
    throw new Error(
      'Set TOKEN_EXCHANGE_TOKEN_URL, or both TOKEN_EXCHANGE_BASE_URL and TOKEN_EXCHANGE_REALM, when TOKEN_EXCHANGE_ENABLED=true',
    );
  }
  const root = assertHttpUrl(base, 'TOKEN_EXCHANGE_BASE_URL').replace(/\/$/, '');
  const prefix = `${root}/realms/${encodeURIComponent(realm)}/protocol/openid-connect`;
  return {
    tokenUrl: `${prefix}/token`,
    revokeUrl: validatedRevoke ?? `${prefix}/revoke`,
  };
}

/**
 * Loads Keycloak token exchange settings from environment variables.
 * Returns `undefined` when `TOKEN_EXCHANGE_ENABLED` is off.
 */
export function loadKeycloakTokenExchangeConfig(
  env: NodeJS.ProcessEnv,
): KeycloakTokenExchangeConfig | undefined {
  const core = loadCoreTokenExchangeConfig(env);
  if (!core) return undefined;
  const { tokenUrl, revokeUrl } = resolveTokenUrl(env);
  if (!revokeUrl) {
    console.warn(
      'keycloak token revocation endpoint could not be derived from TOKEN_EXCHANGE_TOKEN_URL; set TOKEN_EXCHANGE_REVOKE_URL to enable token revocation',
    );
  }
  const clientId = required(env.TOKEN_EXCHANGE_CLIENT_ID, 'TOKEN_EXCHANGE_CLIENT_ID');
  const clientSecret = required(env.TOKEN_EXCHANGE_CLIENT_SECRET, 'TOKEN_EXCHANGE_CLIENT_SECRET');
  return {
    ...core,
    tokenUrl,
    ...(revokeUrl ? { revokeUrl } : {}),
    clientId,
    clientSecret,
    revokeOpaque: readRevokeOpaque(env),
  };
}

/**
 * The `typ` claim of a JWT payload, read without verifying the signature;
 * `undefined` for anything but a 3-part JWT with a string `typ`.
 */
function readJwtTyp(token: string): string | undefined {
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { typ?: unknown } | null;
    return typeof payload?.typ === 'string' && payload.typ ? payload.typ : undefined;
  } catch {
    return undefined;
  }
}

type TokenResponse = { accessToken: string; refreshToken?: string; expiresIn?: number };

async function postToken(url: string, body: URLSearchParams, fetchImpl: typeof fetch): Promise<TokenResponse> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new TokenRequestError('keycloak token request failed', false);
  }
  if (!response.ok) {
    // Read only the OAuth error code, never a description that might echo a token.
    let code: unknown;
    try {
      const parsed = (await response.json()) as { error?: unknown } | null;
      code = parsed && typeof parsed === 'object' ? parsed.error : undefined;
    } catch {
      code = undefined;
    }
    const isClientError = response.status === 400 || response.status === 401;
    const oauthError = isClientError && typeof code === 'string' && code ? code : undefined;
    const invalidGrant = oauthError === 'invalid_grant' || oauthError === 'invalid_token';
    throw new TokenRequestError(`keycloak token request failed (${response.status})`, invalidGrant, oauthError);
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new Error('keycloak token response was not json');
  }
  if (typeof parsed !== 'object' || parsed === null) throw new Error('keycloak token response was not json');
  const record = parsed as Record<string, unknown>;
  if (typeof record.access_token !== 'string' || !record.access_token) {
    throw new Error('keycloak token response has no access token');
  }
  const refreshToken =
    typeof record.refresh_token === 'string' && record.refresh_token ? record.refresh_token : undefined;
  const expiresIn =
    typeof record.expires_in === 'number' && Number.isFinite(record.expires_in) ? record.expires_in : undefined;
  return {
    accessToken: record.access_token,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresIn !== undefined ? { expiresIn } : {}),
  };
}

/**
 * Keycloak + Backstage `keycloak-bearer` implementation of
 * {@link TokenExchangeAdapter}.
 */
export class KeycloakTokenExchangeAdapter implements TokenExchangeAdapter {
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly options: {
      tokenUrl: string;
      revokeUrl?: string;
      clientId: string;
      clientSecret: string;
      revokeOpaque?: boolean;
      now?: () => number;
      fetchImpl?: typeof fetch;
    },
  ) {
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  secrets(): readonly string[] {
    return [this.options.clientSecret];
  }

  async refreshToken(
    refreshToken: string,
  ): Promise<{ accessToken: string; refreshToken?: string; expiresIn?: number }> {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: this.options.clientId,
      client_secret: this.options.clientSecret,
    });
    return postToken(this.options.tokenUrl, body, this.fetchImpl);
  }

  async exchangeToken(
    subjectToken: string,
    target: Pick<ExchangeTarget, 'audience' | 'scope'>,
  ): Promise<{ accessToken: string; expiresAt?: number }> {
    const body = new URLSearchParams({
      grant_type: TOKEN_EXCHANGE_GRANT,
      subject_token: subjectToken,
      subject_token_type: ACCESS_TOKEN_TYPE,
      audience: target.audience,
      client_id: this.options.clientId,
      client_secret: this.options.clientSecret,
    });
    if (target.scope) body.set('scope', target.scope);
    const token = await postToken(this.options.tokenUrl, body, this.fetchImpl);
    const expiresAt =
      token.expiresIn !== undefined ? Math.floor(this.now() / 1000) + token.expiresIn : readJwtExp(token.accessToken);
    return { accessToken: token.accessToken, ...(expiresAt !== undefined ? { expiresAt } : {}) };
  }

  async exchangeSecondaryToken(
    keycloakToken: string,
    refreshUrl: string,
  ): Promise<{ token: string; expiresAt?: number }> {
    const res = await this.fetchImpl(refreshUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${keycloakToken}` },
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`Backstage token exchange failed (${res.status})`);
    }
    const body = (await res.json()) as {
      backstageIdentity?: { token?: unknown; expiresInSeconds?: unknown };
    };
    const token = body?.backstageIdentity?.token;
    if (typeof token !== 'string' || !token.trim()) {
      throw new Error('Backstage token exchange response missing backstageIdentity.token');
    }
    const jwtExp = readJwtExp(token);
    const expiresInSeconds = body?.backstageIdentity?.expiresInSeconds;
    const expiresAt =
      jwtExp ??
      (typeof expiresInSeconds === 'number' && Number.isFinite(expiresInSeconds) && expiresInSeconds > 0
        ? Math.floor(this.now() / 1000) + Math.floor(expiresInSeconds)
        : undefined);
    return { token, expiresAt };
  }

  /**
   * Revokes an offline token. Revoking an online refresh token ends the browser
   * SSO session of the same client, so `typ: "Refresh"` is never revoked. A
   * token with no readable `typ` is revoked only when `revokeOpaque` is set.
   */
  async revokeToken(refreshToken: string): Promise<void> {
    if (!this.options.revokeUrl) {
      console.warn('keycloak token revocation skipped: revokeUrl is not configured (set TOKEN_EXCHANGE_REVOKE_URL)');
      return;
    }
    const typ = readJwtTyp(refreshToken);
    if (typ !== 'Offline' && !(typ === undefined && this.options.revokeOpaque)) {
      console.warn(
        `keycloak token revocation skipped: refresh token typ is '${typ ?? 'unknown'}', not 'Offline'`,
      );
      return;
    }
    const body = new URLSearchParams({
      token: refreshToken,
      token_type_hint: 'refresh_token',
      client_id: this.options.clientId,
      client_secret: this.options.clientSecret,
    });
    const res = await this.fetchImpl(this.options.revokeUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`keycloak token revocation failed (${res.status})`);
    }
  }
}

export function createKeycloakTokenExchangeFromEnv(
  env: NodeJS.ProcessEnv,
  options: { now?: () => number; fetchImpl?: typeof fetch } = {},
): { config: KeycloakTokenExchangeConfig; adapter: KeycloakTokenExchangeAdapter } | undefined {
  const config = loadKeycloakTokenExchangeConfig(env);
  if (!config) return undefined;
  return {
    config,
    adapter: new KeycloakTokenExchangeAdapter({
      tokenUrl: config.tokenUrl,
      revokeUrl: config.revokeUrl,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      revokeOpaque: config.revokeOpaque,
      now: options.now,
      fetchImpl: options.fetchImpl,
    }),
  };
}
