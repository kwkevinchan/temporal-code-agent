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
/** Timeout of one request to a token endpoint. */
export const TOKEN_REQUEST_TIMEOUT_MS = 10_000;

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
 * Core ticket-encryption settings read when `TOKEN_EXCHANGE_ENABLED=true`.
 * IdP-specific settings (issuer, token URL, client credentials) live in the
 * token-exchange adapter package (for example `@temporal-code-agent/auth-keycloak`).
 */
export function loadCoreTokenExchangeConfig(env: NodeJS.ProcessEnv): TokenExchangeConfig | undefined {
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
  return {
    key,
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

export type ExchangeTarget = {
  name: string;
  audience: string;
  scope?: string;
  twoStageExchange?: boolean;
  backstageAuthUrl?: string;
};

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

/**
 * Refreshes the stored user token and exchanges it for an upstream audience via
 * an injected {@link TokenExchangeAdapter}. Plaintext tokens stay in memory;
 * the run row stores JWE ciphertext only. Refresh is serialized per run by
 * {@link RunStore.lockRun}.
 */
export class TokenExchangeService {
  private readonly secretValues: string[] = [];
  /** Plaintext tokens seen for each run, for redaction. Dropped when the run ends. */
  private readonly runSecrets = new Map<string, Set<string>>();
  private readonly cache = new Map<string, { token: string; exp: number }>();
  private readonly now: () => number;

  constructor(
    private readonly options: {
      config: TokenExchangeConfig;
      adapter: TokenExchangeAdapter;
      runs: RunStore;
      now?: () => number;
    },
  ) {
    this.now = options.now ?? Date.now;
    for (const secret of options.adapter.secrets?.() ?? []) {
      this.track(secret);
    }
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
   * {@link TOKEN_REFRESH_SKEW_SECONDS} (or immediately when `opts.force` is true
   * or when the stored ticket is refresh-token-only). `upstream` is recorded if a refresh fails.
   */
  async userAccessToken(runId: string, upstream?: string, opts?: { force?: boolean }): Promise<UserTokenResult> {
    return this.options.runs.lockRun<UserTokenResult>(
      runId,
      async (record): Promise<{ result: UserTokenResult; update?: RunLockUpdate }> => {
        const opened = this.openStored(record);
        if (!opened) return { result: { ok: false as const, reason: 'no-auth' as const } };
        if (!opts?.force && opened.payload.accessToken && !this.needsRefresh(opened.payload.accessToken)) {
          return { result: { ok: true as const, accessToken: opened.payload.accessToken } };
        }
        if (!opened.payload.refreshToken) {
          return { result: { ok: false as const, reason: 'no-auth' as const } };
        }
        try {
          const refreshed = await this.options.adapter.refreshToken(opened.payload.refreshToken);
          this.track(refreshed.accessToken, runId);
          if (refreshed.refreshToken) this.track(refreshed.refreshToken, runId);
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

  /**
   * Mints a fresh Backstage user token from the run's stored offline/refresh token
   * via Keycloak refresh + `keycloak-bearer /refresh` secondary exchange.
   * Plaintext tokens stay inside the orchestrator and are tracked for redaction.
   */
  async exchangeBackstageToken(
    runId: string,
    backstageAuthUrl: string,
    opts?: { freshPerCall?: boolean },
  ): Promise<
    | { ok: true; token: string; expiresAt?: number }
    | { ok: false; reason: 'no-auth' | 'reauth' | 'temporary'; message: string }
  > {
    if (!this.options.adapter.exchangeSecondaryToken) {
      return {
        ok: false,
        reason: 'temporary',
        message: 'Secondary Backstage token exchange is not supported by the configured adapter.',
      };
    }
    const user = await this.userAccessToken(runId, 'backstage', { force: opts?.freshPerCall ?? true });
    if (!user.ok) {
      const msg = this.userTokenFailure('backstage', user.reason);
      return { ok: false, reason: user.reason, message: msg.ok ? '' : msg.message };
    }
    try {
      const secondary = await this.options.adapter.exchangeSecondaryToken(user.accessToken, backstageAuthUrl);
      this.track(secondary.token, runId);
      return { ok: true, token: secondary.token, ...(secondary.expiresAt !== undefined ? { expiresAt: secondary.expiresAt } : {}) };
    } catch {
      return { ok: false, reason: 'temporary', message: 'Backstage token exchange failed.' };
    }
  }

  /** Bearer header for one upstream, from the in-memory cache or a fresh exchange. */
  async authorizationHeader(
    runId: string,
    target: ExchangeTarget,
    opts?: { freshPerCall?: boolean },
  ): Promise<UpstreamTokenResult> {
    let freshPerCall = opts?.freshPerCall === true;
    if (!freshPerCall) {
      const runRecord = await this.options.runs.find(runId, { includeExpired: true });
      if (runRecord?.extra.offlineDelegation === true) {
        freshPerCall = true;
      }
    }
    if (!freshPerCall) {
      const cached = this.cached(runId, target.name);
      if (cached) return { ok: true, headers: { Authorization: `Bearer ${cached}` } };
    }
    const user = await this.userAccessToken(runId, target.name, freshPerCall ? { force: true } : undefined);
    if (!user.ok) {
      return this.userTokenFailure(target.name, user.reason);
    }
    try {
      if (target.twoStageExchange) {
        if (!target.backstageAuthUrl) {
          return { ok: false, message: `Upstream "${target.name}" two-stage exchange is missing backstageAuthUrl.` };
        }
        if (!this.options.adapter.exchangeSecondaryToken) {
          return { ok: false, message: `Upstream "${target.name}" two-stage exchange is not supported by the configured adapter.` };
        }
        const secondary = await this.options.adapter.exchangeSecondaryToken(user.accessToken, target.backstageAuthUrl);
        if (freshPerCall) {
          this.track(secondary.token, runId);
        } else {
          this.remember(runId, target.name, secondary.token, secondary.expiresAt);
        }
        return { ok: true, headers: { Authorization: `Bearer ${secondary.token}` } };
      }
      const exchanged = await this.options.adapter.exchangeToken(user.accessToken, target);
      if (freshPerCall) {
        this.track(exchanged.accessToken, runId);
      } else {
        this.remember(runId, target.name, exchanged.accessToken, exchanged.expiresAt);
      }
      return { ok: true, headers: { Authorization: `Bearer ${exchanged.accessToken}` } };
    } catch (error) {
      // RFC 8693 token exchange reports a revoked/inactive subject_token as
      // invalid_grant, invalid_token, or invalid_request.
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
          const retried = await this.options.adapter.exchangeToken(refreshed.accessToken, target);
          if (freshPerCall) {
            this.track(retried.accessToken, runId);
          } else {
            this.remember(runId, target.name, retried.accessToken, retried.expiresAt);
          }
          return { ok: true, headers: { Authorization: `Bearer ${retried.accessToken}` } };
        } catch {
          return { ok: false, message: `Upstream "${target.name}" token exchange failed.` };
        }
      }
      return { ok: false, message: `Upstream "${target.name}" token exchange failed.` };
    }
  }

  private openStored(record: RunRecord | undefined): { header: TicketHeader; payload: TicketPayload } | undefined {
    const ticket = record && typeof record.extra.ticket === 'string' ? record.extra.ticket : undefined;
    if (!ticket) return undefined;
    try {
      const opened = decryptTicket(this.options.config.key, ticket);
      if (opened.payload.accessToken) this.track(opened.payload.accessToken, record?.runId);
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
   * ended, and its stored ticket (optionally revoking the stored refresh token
   * when `opts.revoke` is true and the adapter supports revocation).
   */
  async forgetRun(runId: string, opts?: { revoke?: boolean }): Promise<void> {
    const prefix = cacheKey(runId, '');
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
    this.runSecrets.delete(runId);
    let refreshTokenToRevoke: string | undefined;
    await this.options.runs.lockRun(runId, async record => {
      if (!record || record.extra.ticket === undefined) return { result: undefined };
      if (opts?.revoke && this.options.adapter.revokeToken) {
        const opened = this.openStored(record);
        refreshTokenToRevoke = opened?.payload.refreshToken;
      }
      const extra = { ...record.extra };
      delete extra.ticket;
      return { result: undefined, update: { extra } };
    });
    if (refreshTokenToRevoke && this.options.adapter.revokeToken) {
      await this.options.adapter.revokeToken(refreshTokenToRevoke).catch(error => {
        console.warn(
          `token revocation failed for run ${runId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
  }

  /** Test helper: number of cached upstream tokens and tracked run secrets. */
  memoryFootprint(): { cached: number; runs: number } {
    return { cached: this.cache.size, runs: this.runSecrets.size };
  }
}

export function ticketTriggerOf(header: TicketHeader): TicketTrigger {
  return header.trigger;
}

function cacheKey(runId: string, upstream: string): string {
  return `${runId}\0${upstream}`;
}

export function parseRefreshInterval(raw: string | undefined): number {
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
