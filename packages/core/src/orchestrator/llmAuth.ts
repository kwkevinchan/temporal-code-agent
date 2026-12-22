import type { LlmConfig, LlmOAuthConfig } from '../domain/shared/constants';
import { readJwtExp } from './mcp/ticket';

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
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : undefined;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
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
      // Read only the short OAuth error code, never error_description or raw body.
      let code: string | undefined;
      try {
        const parsed = (await response.json()) as { error?: unknown } | null;
        if (parsed && typeof parsed === 'object' && typeof parsed.error === 'string' && SAFE_OAUTH_ERROR_RE.test(parsed.error)) {
          code = parsed.error;
        }
      } catch {
        code = undefined;
      }
      throw new Error(`LLM OAuth token request failed (HTTP ${response.status}${code ? `: ${code}` : ''})`);
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new Error('LLM OAuth token response was not valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('LLM OAuth token response was not a JSON object');
    }

    const record = parsed as Record<string, unknown>;
    const accessToken = typeof record.access_token === 'string' ? record.access_token.trim() : '';
    if (!accessToken) {
      throw new Error('LLM OAuth token response missing access_token');
    }

    let ttlSeconds = parseExpiresInSeconds(record.expires_in);
    if (ttlSeconds === undefined) {
      const jwtExp = readJwtExp(accessToken);
      if (jwtExp !== undefined) {
        const remaining = jwtExp - Math.floor(startedAt / 1000);
        if (remaining > 0) ttlSeconds = remaining;
      }
    }

    if (ttlSeconds !== undefined) {
      const ttlMs = ttlSeconds * 1000;
      const configuredSkewMs = this.config.refreshSkewSeconds * 1000;
      // Clamp skew to half of the TTL so short-lived tokens are still cached.
      const effectiveSkewMs = Math.min(configuredSkewMs, Math.floor(ttlMs / 2));
      const refreshAt = startedAt + ttlMs - effectiveSkewMs;
      if (refreshAt > startedAt) {
        this.cached = { token: accessToken, refreshAt };
      } else {
        this.cached = undefined;
      }
    } else {
      this.cached = undefined;
    }

    return accessToken;
  }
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
