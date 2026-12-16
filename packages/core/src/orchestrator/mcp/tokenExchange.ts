import type { RunLockUpdate, RunRecord, RunStore } from '../store/types';
import {
  decodeExchangeKey,
  decryptTicket,
  encryptTicket,
  readJwtExp,
  TicketError,
  type TicketHeader,
  type TicketPayload,
  type TicketTrigger,
} from './ticket';

/** Refresh an access token this many seconds before it expires. */
export const TOKEN_REFRESH_SKEW_SECONDS = 60;
/** Lifetime written into a re-encrypted ticket (`exp` is a NumericDate). */
export const TICKET_LIFETIME_SECONDS = 300;
/** Default wait between refreshes while a run is waiting (10 minutes). */
export const DEFAULT_REFRESH_INTERVAL_MS = 10 * 60 * 1000;

export const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
export const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';

export const AUTOMATIC_RUN_MESSAGE = (name: string) =>
  `This run was triggered automatically and has no user identity, so upstream "${name}" cannot be used.`;

export const NO_USER_AUTH_MESSAGE = (name: string) =>
  `This run has no user authorization, so upstream "${name}" cannot be used.`;

export const REAUTH_MESSAGE = 'Authorization expired; the initiator must sign in again to continue.';

export const NOT_SUPPORTED_MESSAGE = (name: string) =>
  `Upstream "${name}" uses auth type token-exchange, which is not supported yet.`;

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

export type TokenExchangeConfig = {
  key: Buffer;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  refreshIntervalMs: number;
  ticketLifetimeSeconds: number;
};

export type ReauthMark = {
  upstream: string;
  /** ISO-8601 time the authorization was found to be unusable. */
  at: string;
};

export function isReauthMark(value: unknown): value is ReauthMark {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const mark = value as Record<string, unknown>;
  return typeof mark.upstream === 'string' && typeof mark.at === 'string' && mark.at.length > 0;
}

/**
 * Settings required when `TOKEN_EXCHANGE_ENABLED=true`.
 * Returns undefined when the switch is off. Throws a message that names the
 * missing or invalid setting when the switch is on.
 */
export function loadTokenExchangeConfig(env: NodeJS.ProcessEnv): TokenExchangeConfig | undefined {
  if (!tokenExchangeEnabled(env)) return undefined;
  let key: Buffer;
  try {
    key = decodeExchangeKey(env.TOKEN_EXCHANGE_KEY ?? '');
  } catch (error) {
    const detail = error instanceof TicketError ? error.message : 'invalid';
    throw new Error(
      `TOKEN_EXCHANGE_KEY is required when TOKEN_EXCHANGE_ENABLED=true and must be a 32-byte key encoded as base64 or base64url (${detail})`,
    );
  }
  const tokenUrl = resolveTokenUrl(env);
  const clientId = required(env.TOKEN_EXCHANGE_CLIENT_ID, 'TOKEN_EXCHANGE_CLIENT_ID');
  const clientSecret = required(env.TOKEN_EXCHANGE_CLIENT_SECRET, 'TOKEN_EXCHANGE_CLIENT_SECRET');
  return {
    key,
    tokenUrl,
    clientId,
    clientSecret,
    refreshIntervalMs: parseRefreshInterval(env.TOKEN_EXCHANGE_REFRESH_INTERVAL),
    ticketLifetimeSeconds: TICKET_LIFETIME_SECONDS,
  };
}

export type UserTokenResult =
  | { ok: true; accessToken: string }
  | { ok: false; reason: 'no-auth' | 'reauth' | 'temporary' };

export type UpstreamTokenResult =
  | { ok: true; headers: Record<string, string> }
  | { ok: false; message: string };

type ExchangeTarget = {
  name: string;
  audience: string;
  scope?: string;
  twoStageExchange?: boolean;
  backstageAuthUrl?: string;
};

/**
 * Refreshes the stored user token and exchanges it for an upstream audience.
 * Plaintext tokens stay in memory. The run row stores ciphertext only.
 * Refresh is serialized per run by {@link RunStore.lockRun}.
 */
export class TokenExchangeService {
  private readonly secretValues: string[] = [];
  /** Plaintext tokens seen for each run, for redaction. Dropped when the run ends. */
  private readonly runSecrets = new Map<string, Set<string>>();
  private readonly cache = new Map<string, { token: string; exp: number }>();
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly options: {
      config: TokenExchangeConfig;
      runs: RunStore;
      now?: () => number;
      fetchImpl?: typeof fetch;
    },
  ) {
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.track(options.config.clientSecret);
  }

  get config(): TokenExchangeConfig {
    return this.options.config;
  }

  secrets(): readonly string[] {
    const all = [...this.secretValues];
    for (const set of this.runSecrets.values()) all.push(...set);
    return all;
  }

  /**
   * User access token for this run, refreshed when it expires within
   * {@link TOKEN_REFRESH_SKEW_SECONDS}. `upstream` is recorded if a refresh fails.
   */
  async userAccessToken(runId: string, upstream?: string, opts?: { force?: boolean }): Promise<UserTokenResult> {
    return this.options.runs.lockRun<UserTokenResult>(
      runId,
      async (record): Promise<{ result: UserTokenResult; update?: RunLockUpdate }> => {
        const opened = this.openStored(record);
        if (!opened) return { result: { ok: false as const, reason: 'no-auth' as const } };
        if (!opts?.force && !this.needsRefresh(opened.payload.accessToken)) {
          return { result: { ok: true as const, accessToken: opened.payload.accessToken } };
        }
        if (!opened.payload.refreshToken) {
          return { result: { ok: false as const, reason: 'no-auth' as const } };
        }
        try {
          const refreshed = await this.refreshGrant(runId, opened.payload.refreshToken);
          const payload: TicketPayload = {
            accessToken: refreshed.accessToken,
            refreshToken: refreshed.refreshToken ?? opened.payload.refreshToken,
          };
          const ticket = encryptTicket(this.options.config.key, this.nextHeader(opened.header), payload);
          return {
            result: { ok: true as const, accessToken: refreshed.accessToken },
            update: { extra: { ...record!.extra, ticket } },
          };
        } catch (error) {
          // Only a rejected refresh token means the initiator must sign in again.
          // Network errors, timeouts, 5xx and other failures are temporary.
          if (!(error instanceof TokenRequestError && error.invalidGrant)) {
            return { result: { ok: false as const, reason: 'temporary' as const } };
          }
          const extra = {
            ...record!.extra,
            reauthRequired: { upstream: upstream ?? '', at: new Date(this.now()).toISOString() },
          };
          return { result: { ok: false as const, reason: 'reauth' as const }, update: { extra } };
        }
      },
    );
  }

  private userTokenFailure(targetName: string, reason: 'no-auth' | 'reauth' | 'temporary'): UpstreamTokenResult {
    if (reason === 'temporary') {
      return { ok: false, message: `Upstream "${targetName}" authorization is temporarily unavailable. Try again later.` };
    }
    return { ok: false, message: reason === 'reauth' ? REAUTH_MESSAGE : NO_USER_AUTH_MESSAGE(targetName) };
  }

  /** Bearer header for one upstream, from the in-memory cache or a fresh exchange. */
  async authorizationHeader(runId: string, target: ExchangeTarget): Promise<UpstreamTokenResult> {
    const cached = this.cached(runId, target.name);
    if (cached) return { ok: true, headers: { Authorization: `Bearer ${cached}` } };
    const user = await this.userAccessToken(runId, target.name);
    if (!user.ok) {
      return this.userTokenFailure(target.name, user.reason);
    }
    try {
      if (target.twoStageExchange) {
        if (!target.backstageAuthUrl) {
          return { ok: false, message: `Upstream "${target.name}" two-stage exchange is missing backstageAuthUrl.` };
        }
        const bs = await this.exchangeBackstageToken(user.accessToken, target.backstageAuthUrl);
        this.remember(runId, target.name, bs.token, bs.expiresAt);
        return { ok: true, headers: { Authorization: `Bearer ${bs.token}` } };
      }
      const exchanged = await this.exchangeGrant(user.accessToken, target);
      this.remember(runId, target.name, exchanged.accessToken, exchanged.expiresAt);
      return { ok: true, headers: { Authorization: `Bearer ${exchanged.accessToken}` } };
    } catch (error) {
      // RFC 8693 token exchange reports a revoked/inactive subject_token as
      // invalid_grant, invalid_token, or (in Keycloak 26+) invalid_request.
      // Only a rejected forced refresh marks reauthRequired.
      if (
        !target.twoStageExchange &&
        error instanceof TokenRequestError &&
        (error.invalidGrant || error.oauthError === 'invalid_request')
      ) {
        const refreshed = await this.userAccessToken(runId, target.name, { force: true });
        if (!refreshed.ok) {
          return this.userTokenFailure(target.name, refreshed.reason);
        }
        try {
          const retried = await this.exchangeGrant(refreshed.accessToken, target);
          this.remember(runId, target.name, retried.accessToken, retried.expiresAt);
          return { ok: true, headers: { Authorization: `Bearer ${retried.accessToken}` } };
        } catch {
          return { ok: false, message: `Upstream "${target.name}" token exchange failed.` };
        }
      }
      return { ok: false, message: `Upstream "${target.name}" token exchange failed.` };
    }
  }

  private async exchangeBackstageToken(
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

  private openStored(record: RunRecord | undefined): { header: TicketHeader; payload: TicketPayload } | undefined {
    const ticket = record && typeof record.extra.ticket === 'string' ? record.extra.ticket : undefined;
    if (!ticket) return undefined;
    try {
      const opened = decryptTicket(this.options.config.key, ticket);
      this.track(opened.payload.accessToken, record?.runId);
      if (opened.payload.refreshToken) this.track(opened.payload.refreshToken, record?.runId);
      return opened;
    } catch {
      return undefined;
    }
  }

  private needsRefresh(accessToken: string): boolean {
    const exp = readJwtExp(accessToken);
    if (exp === undefined) return true;
    return exp * 1000 - this.now() < TOKEN_REFRESH_SKEW_SECONDS * 1000;
  }

  private nextHeader(header: TicketHeader): TicketHeader {
    return {
      alg: 'dir',
      enc: 'A256GCM',
      workflowId: header.workflowId,
      requestedBy: header.requestedBy,
      trigger: header.trigger,
      exp: Math.floor(this.now() / 1000) + this.options.config.ticketLifetimeSeconds,
    };
  }

  private cached(runId: string, upstream: string): string | undefined {
    const hit = this.cache.get(cacheKey(runId, upstream));
    if (!hit) return undefined;
    if (hit.exp * 1000 - this.now() < TOKEN_REFRESH_SKEW_SECONDS * 1000) {
      this.cache.delete(cacheKey(runId, upstream));
      return undefined;
    }
    this.track(hit.token, runId);
    return hit.token;
  }

  private remember(runId: string, upstream: string, token: string, exp: number | undefined) {
    this.track(token, runId);
    if (exp === undefined) return;
    this.cache.set(cacheKey(runId, upstream), { token, exp });
  }

  private track(secret: string, runId?: string) {
    if (!secret || secret.length < 6) return;
    if (runId === undefined) {
      if (!this.secretValues.includes(secret)) this.secretValues.push(secret);
      return;
    }
    let set = this.runSecrets.get(runId);
    if (!set) {
      set = new Set();
      this.runSecrets.set(runId, set);
    }
    set.add(secret);
  }

  /**
   * Drops the in-memory upstream tokens and redaction secrets of a run that
   * ended, and its stored ticket. Safe to call for a run that has none.
   */
  async forgetRun(runId: string): Promise<void> {
    const prefix = cacheKey(runId, '');
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
    this.runSecrets.delete(runId);
    await this.options.runs.lockRun(runId, async record => {
      if (!record || record.extra.ticket === undefined) return { result: undefined };
      const extra = { ...record.extra };
      delete extra.ticket;
      return { result: undefined, update: { extra } };
    });
  }

  /** Test helper: number of cached upstream tokens and tracked run secrets. */
  memoryFootprint(): { cached: number; runs: number } {
    return { cached: this.cache.size, runs: this.runSecrets.size };
  }

  private async refreshGrant(runId: string, refreshToken: string): Promise<{ accessToken: string; refreshToken?: string }> {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: this.options.config.clientId,
      client_secret: this.options.config.clientSecret,
    });
    const token = await postToken(this.options.config.tokenUrl, body, this.fetchImpl);
    this.track(token.accessToken, runId);
    if (token.refreshToken) this.track(token.refreshToken, runId);
    return token;
  }

  private async exchangeGrant(
    subjectToken: string,
    target: ExchangeTarget,
  ): Promise<{ accessToken: string; expiresAt?: number }> {
    const body = new URLSearchParams({
      grant_type: TOKEN_EXCHANGE_GRANT,
      subject_token: subjectToken,
      subject_token_type: ACCESS_TOKEN_TYPE,
      audience: target.audience,
      client_id: this.options.config.clientId,
      client_secret: this.options.config.clientSecret,
    });
    if (target.scope) body.set('scope', target.scope);
    const token = await postToken(this.options.config.tokenUrl, body, this.fetchImpl);
    const expiresAt =
      token.expiresIn !== undefined ? Math.floor(this.now() / 1000) + token.expiresIn : readJwtExp(token.accessToken);
    return { accessToken: token.accessToken, ...(expiresAt !== undefined ? { expiresAt } : {}) };
  }
}

export function ticketTriggerOf(header: TicketHeader): TicketTrigger {
  return header.trigger;
}

function cacheKey(runId: string, upstream: string): string {
  return `${runId}\0${upstream}`;
}

function required(value: string | undefined, name: string): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) {
    throw new Error(`${name} is required when TOKEN_EXCHANGE_ENABLED=true`);
  }
  return trimmed;
}

function resolveTokenUrl(env: NodeJS.ProcessEnv): string {
  const direct = env.TOKEN_EXCHANGE_TOKEN_URL?.trim();
  if (direct) return assertHttpUrl(direct, 'TOKEN_EXCHANGE_TOKEN_URL');
  const base = env.TOKEN_EXCHANGE_BASE_URL?.trim();
  const realm = env.TOKEN_EXCHANGE_REALM?.trim();
  if (!base || !realm) {
    throw new Error(
      'Set TOKEN_EXCHANGE_TOKEN_URL, or both TOKEN_EXCHANGE_BASE_URL and TOKEN_EXCHANGE_REALM, when TOKEN_EXCHANGE_ENABLED=true',
    );
  }
  const root = assertHttpUrl(base, 'TOKEN_EXCHANGE_BASE_URL').replace(/\/$/, '');
  return `${root}/realms/${encodeURIComponent(realm)}/protocol/openid-connect/token`;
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

function parseRefreshInterval(raw: string | undefined): number {
  if (!raw?.trim()) return DEFAULT_REFRESH_INTERVAL_MS;
  const match = /^(\d+)(ms|s|m|h)?$/.exec(raw.trim());
  if (!match) {
    throw new Error(
      'TOKEN_EXCHANGE_REFRESH_INTERVAL must be a positive number of seconds, or a number with a unit ms, s, m, or h',
    );
  }
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error('TOKEN_EXCHANGE_REFRESH_INTERVAL must be a positive duration');
  }
  const unit = match[2] ?? 's';
  const ms = unit === 'ms' ? amount : unit === 's' ? amount * 1000 : unit === 'm' ? amount * 60_000 : amount * 3_600_000;
  if (ms < 1_000) {
    throw new Error('TOKEN_EXCHANGE_REFRESH_INTERVAL must be at least 1 second');
  }
  return ms;
}

type TokenResponse = { accessToken: string; refreshToken?: string; expiresIn?: number };

/** Timeout of one request to the token endpoint. */
export const TOKEN_REQUEST_TIMEOUT_MS = 10_000;

/** Failure of a token endpoint request. `invalidGrant` is true only when the grant itself was rejected. */
export class TokenRequestError extends Error {
  constructor(
    message: string,
    readonly invalidGrant: boolean,
    readonly oauthError?: string,
  ) {
    super(message);
    this.name = 'TokenRequestError';
  }
}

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
  return { accessToken: record.access_token, ...(refreshToken ? { refreshToken } : {}), ...(expiresIn !== undefined ? { expiresIn } : {}) };
}
