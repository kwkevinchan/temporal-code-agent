import type { LlmConfig, LlmOAuthConfig } from '../../domain/shared/constants';
import { isRecord } from '../../domain/shared/record';
// TODO(refactor): move with the ticket module in the next commit
import { readJwtExp } from '../../orchestrator/mcp/ticket';

/** Timeout of one OAuth 2.0 client_credentials token request. */
export const LLM_OAUTH_TOKEN_TIMEOUT_MS = 10_000;

/**
 * Provides an upstream LLM Bearer token (without the `Bearer ` prefix).
 * Held only in orchestrator memory and never exposed to sandboxes or workflow history.
 */
export interface LlmAuthProvider {
  /** Whether the provider can obtain a fresh token after an upstream 401. */
  readonly supportsRefresh: boolean;
  /** Returns a Bearer token ready for the `Authorization` header. */
  getToken(): Promise<string>;
  /**
   * Invalidates a cached token. When `failedToken` is supplied, only clears the
   * cache if the currently cached token matches `failedToken` so concurrent
   * callers do not wipe out a newly refreshed token.
   */
  invalidate(failedToken?: string): void;
}

/** Static Bearer API key provider (`LLM_API_KEY`). */
export function createStaticLlmAuthProvider(apiKey: string): LlmAuthProvider {
  return {
    supportsRefresh: false,
    async getToken(): Promise<string> {
      return apiKey;
    },
    invalidate(): void {
      // Static keys have no cache to clear.
    },
  };
}

export type OAuthClientCredentialsOptions = {
  now?: () => number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

type CachedToken = {
  token: string;
  /** Epoch ms at or after which the next `getToken()` refreshes proactively. */
  refreshAt: number;
};

const SAFE_OAUTH_ERROR_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function parseExpiresInSeconds(raw: unknown): number | undefined {
  const isNumeric = typeof raw === 'number' || (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim()));
  const seconds = isNumeric ? Number(raw) : NaN;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

/** Reads only the short OAuth error code, never `error_description` or the raw body. */
async function readOAuthErrorCode(response: Response): Promise<string | undefined> {
  const body: unknown = await response.json().catch(() => undefined);
  const code = isRecord(body) ? body.error : undefined;
  return typeof code === 'string' && SAFE_OAUTH_ERROR_RE.test(code) ? code : undefined;
}

/**
 * In-memory OAuth 2.0 `client_credentials` token provider with single-flight
 * deduplication, proactive refresh before expiry (clamped for short TTLs), and
 * sanitized errors that never leak client secrets or access tokens.
 */
export class OAuthClientCredentialsTokenProvider implements LlmAuthProvider {
  readonly supportsRefresh = true;
  private cached?: CachedToken;
  private inflight?: Promise<string>;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly config: LlmOAuthConfig,
    options: OAuthClientCredentialsOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? LLM_OAUTH_TOKEN_TIMEOUT_MS;
  }

  async getToken(): Promise<string> {
    if (this.cached && this.now() < this.cached.refreshAt) {
      return this.cached.token;
    }
    if (this.inflight) {
      return this.inflight;
    }
    const pending = this.fetchAndCache().finally(() => {
      if (this.inflight === pending) {
        this.inflight = undefined;
      }
    });
    this.inflight = pending;
    return pending;
  }

  invalidate(failedToken?: string): void {
    if (!this.cached) return;
    if (failedToken === undefined || this.cached.token === failedToken) {
      this.cached = undefined;
    }
  }

  private async fetchAndCache(): Promise<string> {
    const startedAt = this.now();
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    });
    if (this.config.scope) body.set('scope', this.config.scope);
    if (this.config.audience) body.set('audience', this.config.audience);

    let response: Response;
    try {
      response = await this.fetchImpl(this.config.tokenUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new Error('LLM OAuth token request failed: network error or timeout');
    }

    if (!response.ok) {
      const code = await readOAuthErrorCode(response);
      throw new Error(`LLM OAuth token request failed (HTTP ${response.status}${code ? `: ${code}` : ''})`);
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new Error('LLM OAuth token response was not valid JSON');
    }
    if (!isRecord(parsed)) {
      throw new Error('LLM OAuth token response was not a JSON object');
    }
    const token = typeof parsed.access_token === 'string' ? parsed.access_token.trim() : '';
    if (!token) {
      throw new Error('LLM OAuth token response missing access_token');
    }

    const ttlMs = 1000 * (parseExpiresInSeconds(parsed.expires_in) ?? secondsUntilJwtExpiry(token, startedAt));
    // Clamp skew to half of the TTL so short-lived tokens are still cached.
    const skewMs = Math.min(this.config.refreshSkewSeconds * 1000, Math.floor(ttlMs / 2));
    const refreshAt = startedAt + ttlMs - skewMs;
    this.cached = refreshAt > startedAt ? { token, refreshAt } : undefined;
    return token;
  }
}

/** Zero when the token is not a JWT, has no `exp`, or is already expired. */
function secondsUntilJwtExpiry(token: string, nowMs: number): number {
  const exp = readJwtExp(token);
  return exp === undefined ? 0 : Math.max(0, exp - Math.floor(nowMs / 1000));
}

/**
 * Sends an upstream LLM request. After a 401 it retries once with a new token
 * when the provider can get one.
 */
export async function sendWithLlmAuth(
  auth: LlmAuthProvider,
  send: (token: string) => Promise<Response>,
): Promise<Response> {
  const token = await auth.getToken();
  const response = await send(token);
  if (response.status !== 401 || !auth.supportsRefresh) return response;
  await response.body?.cancel().catch(() => undefined);
  auth.invalidate(token);
  return send(await auth.getToken());
}

/** Creates an {@link LlmAuthProvider} from a validated {@link LlmConfig}. */
export function createLlmAuthProvider(
  config: LlmConfig,
  options: OAuthClientCredentialsOptions = {},
): LlmAuthProvider {
  if (config.oauth && config.apiKey) {
    throw new Error('Cannot configure both static apiKey and OAuth for LLM authentication');
  }
  if (config.oauth) {
    return new OAuthClientCredentialsTokenProvider(config.oauth, options);
  }
  if (config.apiKey) {
    return createStaticLlmAuthProvider(config.apiKey);
  }
  throw new Error('LLM configuration requires either apiKey or oauth');
}
