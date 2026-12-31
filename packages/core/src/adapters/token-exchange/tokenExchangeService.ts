import type {
  ExchangeTarget,
  TokenExchangeAdapter,
  UpstreamTokenResult,
  UserTokenResult,
} from '../../usecases/ports/tokenExchange';
import type { RunLockUpdate, RunRecord, RunStore } from '../../domain/ledger/ports';
import { isRecord } from '../../domain/shared/record';

export type {
  ExchangeTarget,
  TokenExchangeAdapter,
  UpstreamTokenResult,
  UserTokenResult,
};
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
  return isRecord(value) && typeof value.upstream === 'string' && typeof value.at === 'string' && value.at.length > 0;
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
        const { accessToken, refreshToken } = opened?.payload ?? {};
        if (!opts?.force && accessToken && !this.needsRefresh(accessToken)) {
          return { result: { ok: true, accessToken } };
        }
        if (!record || !opened || !refreshToken) return { result: { ok: false, reason: 'no-auth' } };
        try {
          const refreshed = await this.options.adapter.refreshToken(refreshToken);
          this.track(refreshed.accessToken, runId);
          if (refreshed.refreshToken) this.track(refreshed.refreshToken, runId);
          const ticket = encryptTicket(this.options.config.key, this.nextHeader(opened.header), {
            accessToken: refreshed.accessToken,
            refreshToken: refreshed.refreshToken ?? refreshToken,
          });
          return {
            result: { ok: true, accessToken: refreshed.accessToken },
            update: { extra: { ...record.extra, ticket } },
          };
        } catch (error) {
          // Only a rejected refresh token means the initiator must sign in again.
          // Network errors, timeouts, 5xx and other failures are temporary.
          if (!(error instanceof TokenRequestError && error.invalidGrant)) {
            return { result: { ok: false, reason: 'temporary' } };
          }
          const reauthRequired: ReauthMark = { upstream: upstream ?? '', at: new Date(this.now()).toISOString() };
          return { result: { ok: false, reason: 'reauth' }, update: { extra: { ...record.extra, reauthRequired } } };
        }
      },
    );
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
    | { ok: false; reason: UserTokenFailure; message: string }
  > {
    const { adapter } = this.options;
    if (!adapter.exchangeSecondaryToken) {
      const message = 'Secondary Backstage token exchange is not supported by the configured adapter.';
      return { ok: false, reason: 'temporary', message };
    }
    const user = await this.userAccessToken(runId, 'backstage', { force: opts?.freshPerCall ?? true });
    if (!user.ok) return { ok: false, reason: user.reason, message: userTokenMessage('backstage', user.reason) };
    try {
      const { token, expiresAt } = await adapter.exchangeSecondaryToken(user.accessToken, backstageAuthUrl);
      this.track(token, runId);
      return { ok: true, token, ...(expiresAt !== undefined ? { expiresAt } : {}) };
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
    const freshPerCall = opts?.freshPerCall === true || (await this.isOfflineDelegation(runId));
    const cached = freshPerCall ? undefined : this.cached(runId, target.name);
    if (cached) return bearer(cached);
    const user = await this.userAccessToken(runId, target.name, { force: freshPerCall });
    if (!user.ok) return { ok: false, message: userTokenMessage(target.name, user.reason) };

    const exchange = this.exchangeFor(target);
    if (typeof exchange === 'string') return { ok: false, message: exchange };
    const attempt = async (accessToken: string): Promise<UpstreamTokenResult> => {
      const { token, expiresAt } = await exchange(accessToken);
      this.track(token, runId);
      if (!freshPerCall && expiresAt !== undefined) {
        this.cache.set(cacheKey(runId, target.name), { token, exp: expiresAt });
      }
      return bearer(token);
    };
    const failed: UpstreamTokenResult = { ok: false, message: `Upstream "${target.name}" token exchange failed.` };
    try {
      return await attempt(user.accessToken);
    } catch (error) {
      if (target.twoStageExchange || !isRejectedSubjectToken(error)) return failed;
    }
    // Only a rejected forced refresh marks reauthRequired.
    const refreshed = await this.userAccessToken(runId, target.name, { force: true });
    if (!refreshed.ok) return { ok: false, message: userTokenMessage(target.name, refreshed.reason) };
    return attempt(refreshed.accessToken).catch(() => failed);
  }

  private async isOfflineDelegation(runId: string): Promise<boolean> {
    const run = await this.options.runs.find(runId, { includeExpired: true });
    return run?.extra.offlineDelegation === true;
  }

  /** The adapter call that turns a user token into this target's token, or why there is none. */
  private exchangeFor(
    target: ExchangeTarget,
  ): string | ((accessToken: string) => Promise<{ token: string; expiresAt?: number }>) {
    const { adapter } = this.options;
    const { name, twoStageExchange, backstageAuthUrl } = target;
    if (!twoStageExchange) {
      return async subjectToken => {
        const { accessToken, expiresAt } = await adapter.exchangeToken(subjectToken, target);
        return { token: accessToken, expiresAt };
      };
    }
    if (!backstageAuthUrl) return `Upstream "${name}" two-stage exchange is missing backstageAuthUrl.`;
    if (!adapter.exchangeSecondaryToken) {
      return `Upstream "${name}" two-stage exchange is not supported by the configured adapter.`;
    }
    return accessToken => adapter.exchangeSecondaryToken!(accessToken, backstageAuthUrl);
  }

  private openStored(record: RunRecord | undefined): { header: TicketHeader; payload: TicketPayload } | undefined {
    const ticket = record?.extra.ticket;
    if (!record || typeof ticket !== 'string' || !ticket) return undefined;
    try {
      const opened = decryptTicket(this.options.config.key, ticket);
      const { accessToken, refreshToken } = opened.payload;
      if (accessToken) this.track(accessToken, record.runId);
      if (refreshToken) this.track(refreshToken, record.runId);
      return opened;
    } catch {
      return undefined;
    }
  }

  private needsRefresh(accessToken: string): boolean {
    const exp = readJwtExp(accessToken);
    return exp === undefined || this.expiresSoon(exp);
  }

  private expiresSoon(exp: number): boolean {
    return exp * 1000 - this.now() < TOKEN_REFRESH_SKEW_SECONDS * 1000;
  }

  private nextHeader(header: TicketHeader): TicketHeader {
    return { ...header, exp: Math.floor(this.now() / 1000) + this.options.config.ticketLifetimeSeconds };
  }

  private cached(runId: string, upstream: string): string | undefined {
    const hit = this.cache.get(cacheKey(runId, upstream));
    if (!hit) return undefined;
    if (this.expiresSoon(hit.exp)) {
      this.cache.delete(cacheKey(runId, upstream));
      return undefined;
    }
    this.track(hit.token, runId);
    return hit.token;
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
    const { adapter, runs } = this.options;
    try {
      const refreshToken = await runs.lockRun<string | undefined>(runId, async record => {
        if (!record || record.extra.ticket === undefined) return { result: undefined };
        const opened = opts?.revoke && adapter.revokeToken ? this.openStored(record) : undefined;
        const { ticket: _ticket, ...extra } = record.extra;
        return { result: opened?.payload.refreshToken, update: { extra } };
      });
      if (refreshToken && adapter.revokeToken) {
        await adapter.revokeToken(refreshToken).catch(error => {
          console.warn(
            `token revocation failed for run ${runId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
    } finally {
      // Last: opening the stored ticket above tracks its tokens again.
      this.runSecrets.delete(runId);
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

type UserTokenFailure = Extract<UserTokenResult, { ok: false }>['reason'];

function userTokenMessage(upstream: string, reason: UserTokenFailure): string {
  if (reason === 'reauth') return REAUTH_MESSAGE;
  if (reason === 'no-auth') return NO_USER_AUTH_MESSAGE(upstream);
  return `Upstream "${upstream}" authorization is temporarily unavailable. Try again later.`;
}

/**
 * RFC 8693 token exchange reports a revoked/inactive subject_token as
 * invalid_grant, invalid_token, or invalid_request.
 */
function isRejectedSubjectToken(error: unknown): boolean {
  return error instanceof TokenRequestError && (error.invalidGrant || error.oauthError === 'invalid_request');
}

function bearer(token: string): UpstreamTokenResult {
  return { ok: true, headers: { Authorization: `Bearer ${token}` } };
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
  const unitMs = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[match[2] ?? 's']!;
  const ms = amount * unitMs;
  if (ms < 1_000) {
    throw new Error('TOKEN_EXCHANGE_REFRESH_INTERVAL must be at least 1 second');
  }
  return ms;
}
