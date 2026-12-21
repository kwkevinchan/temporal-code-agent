import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  createKeycloakTokenExchangeFromEnv,
  KeycloakTokenExchangeAdapter,
  loadKeycloakTokenExchangeConfig,
  TOKEN_EXCHANGE_GRANT,
} from './keycloakAdapter';

const KEY_B64 = Buffer.alloc(32, 7).toString('base64');

function fakeJwt(exp: number): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  return `${header}.${payload}.sig`;
}

test('loadKeycloakTokenExchangeConfig is off by default and validates required settings when enabled', () => {
  assert.equal(loadKeycloakTokenExchangeConfig({}), undefined);
  assert.throws(
    () => loadKeycloakTokenExchangeConfig({ TOKEN_EXCHANGE_ENABLED: 'true' }),
    /TOKEN_EXCHANGE_KEY/,
  );
  assert.throws(
    () =>
      loadKeycloakTokenExchangeConfig({
        TOKEN_EXCHANGE_ENABLED: 'true',
        TOKEN_EXCHANGE_KEY: KEY_B64,
      }),
    /TOKEN_EXCHANGE_TOKEN_URL/,
  );

  const cfg = loadKeycloakTokenExchangeConfig({
    TOKEN_EXCHANGE_ENABLED: 'true',
    TOKEN_EXCHANGE_KEY: KEY_B64,
    TOKEN_EXCHANGE_BASE_URL: 'https://kc.example.com',
    TOKEN_EXCHANGE_REALM: 'demo',
    TOKEN_EXCHANGE_CLIENT_ID: 'orchestrator',
    TOKEN_EXCHANGE_CLIENT_SECRET: 'top-secret',
  });
  assert.ok(cfg);
  assert.equal(cfg.tokenUrl, 'https://kc.example.com/realms/demo/protocol/openid-connect/token');
  assert.equal(cfg.revokeUrl, 'https://kc.example.com/realms/demo/protocol/openid-connect/revoke');
  assert.equal(cfg.clientId, 'orchestrator');
  assert.equal(cfg.clientSecret, 'top-secret');
});

test('KeycloakTokenExchangeAdapter handles refresh, RFC 8693 exchange, Backstage keycloak-bearer refresh, and revoke', async () => {
  const calls: Array<{ url: string; method: string; body?: string; auth?: string }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? String(init.body) : undefined;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method, body, auth: headers.Authorization });

    if (url.endsWith('/token')) {
      const params = new URLSearchParams(body);
      if (params.get('grant_type') === 'refresh_token') {
        return new Response(
          JSON.stringify({ access_token: fakeJwt(2000), refresh_token: 'rt-2', expires_in: 300 }),
          { status: 200 },
        );
      }
      if (params.get('grant_type') === TOKEN_EXCHANGE_GRANT) {
        return new Response(
          JSON.stringify({ access_token: fakeJwt(2500), expires_in: 600 }),
          { status: 200 },
        );
      }
    }
    if (url.endsWith('/api/auth/keycloak-bearer/refresh')) {
      return new Response(
        JSON.stringify({ backstageIdentity: { token: fakeJwt(3000), expiresInSeconds: 3600 } }),
        { status: 200 },
      );
    }
    if (url.endsWith('/revoke')) {
      return new Response('', { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const loaded = createKeycloakTokenExchangeFromEnv(
    {
      TOKEN_EXCHANGE_ENABLED: 'true',
      TOKEN_EXCHANGE_KEY: KEY_B64,
      TOKEN_EXCHANGE_BASE_URL: 'https://kc.example.com',
      TOKEN_EXCHANGE_REALM: 'demo',
      TOKEN_EXCHANGE_CLIENT_ID: 'orchestrator',
      TOKEN_EXCHANGE_CLIENT_SECRET: 'kc-secret',
    },
    { now: () => 1_000_000, fetchImpl: fakeFetch },
  );
  assert.ok(loaded);
  assert.ok(loaded.adapter instanceof KeycloakTokenExchangeAdapter);
  assert.deepEqual(loaded.adapter.secrets(), ['kc-secret']);

  const refreshed = await loaded.adapter.refreshToken('rt-1');
  assert.equal(refreshed.refreshToken, 'rt-2');
  assert.ok(calls[0].body?.includes('grant_type=refresh_token'));

  const exchanged = await loaded.adapter.exchangeToken(refreshed.accessToken, {
    audience: 'backstage',
    scope: 'backstage-actions:read',
  });
  assert.equal(exchanged.expiresAt, 1600);
  assert.ok(calls[1].body?.includes('audience=backstage'));
  assert.ok(calls[1].body?.includes('scope=backstage-actions%3Aread'));

  const secondary = await loaded.adapter.exchangeSecondaryToken(
    refreshed.accessToken,
    'https://backstage.example.com/api/auth/keycloak-bearer/refresh',
  );
  assert.equal(secondary.expiresAt, 3000);
  assert.equal(calls[2].auth, `Bearer ${refreshed.accessToken}`);

  await loaded.adapter.revokeToken('rt-2');
  assert.equal(calls[3].url, 'https://kc.example.com/realms/demo/protocol/openid-connect/revoke');
  assert.ok(calls[3].body?.includes('token=rt-2'));
});
