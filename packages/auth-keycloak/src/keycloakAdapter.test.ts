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

function fakeRefreshToken(typ?: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS512' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(typ === undefined ? {} : { typ })).toString('base64url');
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

  const offline = fakeRefreshToken('Offline');
  await loaded.adapter.revokeToken(offline);
  assert.equal(calls[3].url, 'https://kc.example.com/realms/demo/protocol/openid-connect/revoke');
  assert.equal(new URLSearchParams(calls[3].body).get('token'), offline);
});

test('TOKEN_EXCHANGE_REVOKE_URL overrides derived revoke URL and validates http(s) scheme', () => {
  // Overrides BASE_URL + REALM derivation
  const fromBase = loadKeycloakTokenExchangeConfig({
    TOKEN_EXCHANGE_ENABLED: 'true',
    TOKEN_EXCHANGE_KEY: KEY_B64,
    TOKEN_EXCHANGE_BASE_URL: 'https://kc.example.com',
    TOKEN_EXCHANGE_REALM: 'demo',
    TOKEN_EXCHANGE_REVOKE_URL: 'https://revoke.example.com/custom/revoke',
    TOKEN_EXCHANGE_CLIENT_ID: 'orchestrator',
    TOKEN_EXCHANGE_CLIENT_SECRET: 'top-secret',
  });
  assert.ok(fromBase);
  assert.equal(fromBase.revokeUrl, 'https://revoke.example.com/custom/revoke');

  // Overrides TOKEN_EXCHANGE_TOKEN_URL derivation
  const fromDirect = loadKeycloakTokenExchangeConfig({
    TOKEN_EXCHANGE_ENABLED: 'true',
    TOKEN_EXCHANGE_KEY: KEY_B64,
    TOKEN_EXCHANGE_TOKEN_URL: 'https://idp.example.com/oauth/custom-endpoint',
    TOKEN_EXCHANGE_REVOKE_URL: 'https://idp.example.com/oauth/custom-revoke',
    TOKEN_EXCHANGE_CLIENT_ID: 'orchestrator',
    TOKEN_EXCHANGE_CLIENT_SECRET: 'top-secret',
  });
  assert.ok(fromDirect);
  assert.equal(fromDirect.revokeUrl, 'https://idp.example.com/oauth/custom-revoke');

  // Derives /revoke from TOKEN_EXCHANGE_TOKEN_URL ending in /token (with trailing slash)
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (msg?: unknown) => {
    warnings.push(String(msg));
  };
  try {
    const derived = loadKeycloakTokenExchangeConfig({
      TOKEN_EXCHANGE_ENABLED: 'true',
      TOKEN_EXCHANGE_KEY: KEY_B64,
      TOKEN_EXCHANGE_TOKEN_URL: 'https://idp.example.com/oauth/token/',
      TOKEN_EXCHANGE_CLIENT_ID: 'orchestrator',
      TOKEN_EXCHANGE_CLIENT_SECRET: 'top-secret',
    });
    assert.ok(derived);
    assert.equal(derived.revokeUrl, 'https://idp.example.com/oauth/revoke');
    assert.equal(warnings.length, 0);
  } finally {
    console.warn = origWarn;
  }

  // Rejects invalid URL
  assert.throws(
    () =>
      loadKeycloakTokenExchangeConfig({
        TOKEN_EXCHANGE_ENABLED: 'true',
        TOKEN_EXCHANGE_KEY: KEY_B64,
        TOKEN_EXCHANGE_BASE_URL: 'https://kc.example.com',
        TOKEN_EXCHANGE_REALM: 'demo',
        TOKEN_EXCHANGE_REVOKE_URL: 'ftp://kc.example.com/revoke',
        TOKEN_EXCHANGE_CLIENT_ID: 'orchestrator',
        TOKEN_EXCHANGE_CLIENT_SECRET: 'top-secret',
      }),
    /TOKEN_EXCHANGE_REVOKE_URL must be an http\(s\) URL/,
  );
});

test('non-/token TOKEN_EXCHANGE_TOKEN_URL without TOKEN_EXCHANGE_REVOKE_URL warns without throwing and skips revoke', async () => {
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (msg?: unknown) => {
    warnings.push(String(msg));
  };
  let fetchCalled = false;
  try {
    const loaded = createKeycloakTokenExchangeFromEnv(
      {
        TOKEN_EXCHANGE_ENABLED: 'true',
        TOKEN_EXCHANGE_KEY: KEY_B64,
        TOKEN_EXCHANGE_TOKEN_URL: 'https://idp.example.com/oauth/exchange',
        TOKEN_EXCHANGE_CLIENT_ID: 'orchestrator',
        TOKEN_EXCHANGE_CLIENT_SECRET: 'top-secret',
      },
      {
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response('', { status: 200 });
        },
      },
    );
    assert.ok(loaded);
    assert.equal(loaded.config.revokeUrl, undefined);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /TOKEN_EXCHANGE_REVOKE_URL/);
    assert.equal(warnings[0].includes('top-secret'), false);

    await loaded.adapter.revokeToken('rt-secret-value');
    assert.equal(fetchCalled, false);
    assert.equal(warnings.length, 2);
    assert.match(warnings[1], /TOKEN_EXCHANGE_REVOKE_URL/);
    assert.equal(warnings[1].includes('rt-secret-value'), false);
    assert.equal(warnings[1].includes('top-secret'), false);
  } finally {
    console.warn = origWarn;
  }
});

test('revokeToken throws without leaking secrets or refreshToken when revocation endpoint returns 500', async () => {
  const adapter = new KeycloakTokenExchangeAdapter({
    tokenUrl: 'https://kc.example.com/token',
    revokeUrl: 'https://kc.example.com/revoke',
    clientId: 'orchestrator',
    clientSecret: 'super-secret-client',
    fetchImpl: async () => new Response('sensitive rt-leak super-secret-client', { status: 500 }),
  });

  const offline = fakeRefreshToken('Offline');
  await assert.rejects(
    () => adapter.revokeToken(offline),
    error => {
      const msg = error instanceof Error ? error.message : String(error);
      assert.equal(msg, 'keycloak token revocation failed (500)');
      assert.equal(msg.includes(offline), false);
      assert.equal(msg.includes('super-secret-client'), false);
      return true;
    },
  );
});

test('revokeToken skips the IdP for anything but an offline token and warns without the token', async () => {
  let fetchCalls = 0;
  const adapter = new KeycloakTokenExchangeAdapter({
    tokenUrl: 'https://kc.example.com/token',
    revokeUrl: 'https://kc.example.com/revoke',
    clientId: 'orchestrator',
    clientSecret: 'super-secret-client',
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response('', { status: 200 });
    },
  });
  const cases: Array<[string, string]> = [
    [fakeRefreshToken('Refresh'), 'Refresh'],
    [fakeRefreshToken(), 'unknown'],
    ['opaque-refresh-token', 'unknown'],
    ['not.a-jwt.payload', 'unknown'],
    [fakeRefreshToken('Offline').replace(/\.sig$/, ''), 'unknown'],
  ];
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (msg?: unknown) => {
    warnings.push(String(msg));
  };
  try {
    for (const [token, typ] of cases) {
      warnings.length = 0;
      await adapter.revokeToken(token);
      assert.deepEqual(warnings, [`keycloak token revocation skipped: refresh token typ is '${typ}', not 'Offline'`]);
    }
  } finally {
    console.warn = origWarn;
  }
  assert.equal(fetchCalls, 0);
});

test('revokeOpaque also revokes a token with no readable typ and never a Refresh or other typ', async () => {
  const sent: string[] = [];
  const adapter = new KeycloakTokenExchangeAdapter({
    tokenUrl: 'https://kc.example.com/token',
    revokeUrl: 'https://kc.example.com/revoke',
    clientId: 'orchestrator',
    clientSecret: 'super-secret-client',
    revokeOpaque: true,
    fetchImpl: async (_url, init) => {
      sent.push(new URLSearchParams(String(init?.body)).get('token') ?? '');
      return new Response('', { status: 200 });
    },
  });
  const revoked = [fakeRefreshToken('Offline'), fakeRefreshToken(), 'opaque-refresh-token'];
  const skipped = [fakeRefreshToken('Refresh'), fakeRefreshToken('Bearer')];
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    for (const token of [...revoked, ...skipped]) await adapter.revokeToken(token);
  } finally {
    console.warn = origWarn;
  }
  assert.deepEqual(sent, revoked);
});

test('TOKEN_EXCHANGE_REVOKE_OPAQUE is off by default and accepts only true or false', () => {
  const env = {
    TOKEN_EXCHANGE_ENABLED: 'true',
    TOKEN_EXCHANGE_KEY: KEY_B64,
    TOKEN_EXCHANGE_BASE_URL: 'https://kc.example.com',
    TOKEN_EXCHANGE_REALM: 'demo',
    TOKEN_EXCHANGE_CLIENT_ID: 'orchestrator',
    TOKEN_EXCHANGE_CLIENT_SECRET: 'top-secret',
  };
  assert.equal(loadKeycloakTokenExchangeConfig(env)?.revokeOpaque, false);
  assert.equal(loadKeycloakTokenExchangeConfig({ ...env, TOKEN_EXCHANGE_REVOKE_OPAQUE: 'false' })?.revokeOpaque, false);
  assert.equal(loadKeycloakTokenExchangeConfig({ ...env, TOKEN_EXCHANGE_REVOKE_OPAQUE: 'true' })?.revokeOpaque, true);
  assert.throws(
    () => loadKeycloakTokenExchangeConfig({ ...env, TOKEN_EXCHANGE_REVOKE_OPAQUE: 'yes' }),
    /TOKEN_EXCHANGE_REVOKE_OPAQUE/,
  );
});
