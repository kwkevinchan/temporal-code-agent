import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { LlmOAuthConfig } from '../../domain/shared/constants';
import { createLlmAuthProvider, OAuthClientCredentialsTokenProvider } from './llmAuth';

const CLIENT_SECRET = 'oauth-client-secret-do-not-leak';

const baseOAuth: LlmOAuthConfig = {
  tokenUrl: 'https://idp.example.com/oauth2/token',
  clientId: 'code-agent-llm',
  clientSecret: CLIENT_SECRET,
  scope: 'llm.invoke',
  audience: 'https://llm.example.com',
  refreshSkewSeconds: 60,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('caches token, sends client_credentials parameters, and refreshes proactively before expiry', async () => {
  let now = 1_700_000_000_000;
  const requests: URLSearchParams[] = [];
  let seq = 0;
  const provider = new OAuthClientCredentialsTokenProvider(baseOAuth, {
    now: () => now,
    fetchImpl: async (_url, init) => {
      requests.push(new URLSearchParams(String(init?.body ?? '')));
      seq += 1;
      return jsonResponse({ access_token: `tok-${seq}`, expires_in: 300 });
    },
  });

  const t1 = await provider.getToken();
  assert.equal(t1, 'tok-1');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].get('grant_type'), 'client_credentials');
  assert.equal(requests[0].get('client_id'), 'code-agent-llm');
  assert.equal(requests[0].get('client_secret'), CLIENT_SECRET);
  assert.equal(requests[0].get('scope'), 'llm.invoke');
  assert.equal(requests[0].get('audience'), 'https://llm.example.com');

  // Cache hit before (300 - 60) = 240 s.
  now += 239_000;
  assert.equal(await provider.getToken(), 'tok-1');
  assert.equal(requests.length, 1);

  // Proactive refresh at 240 s (60 s skew before expiry).
  now += 1_000;
  assert.equal(await provider.getToken(), 'tok-2');
  assert.equal(requests.length, 2);
});

test('clamps refresh skew to half of TTL for short-lived tokens', async () => {
  let now = 1_700_000_000_000;
  let calls = 0;
  const provider = new OAuthClientCredentialsTokenProvider(
    { ...baseOAuth, refreshSkewSeconds: 60 },
    {
      now: () => now,
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ access_token: `short-${calls}`, expires_in: 30 });
      },
    },
  );

  // TTL is 30s and skew 60s is clamped to 15s -> cached for 15s.
  assert.equal(await provider.getToken(), 'short-1');
  now += 14_000;
  assert.equal(await provider.getToken(), 'short-1');
  assert.equal(calls, 1);

  now += 1_000;
  assert.equal(await provider.getToken(), 'short-2');
  assert.equal(calls, 2);
});

test('single-flight deduplicates concurrent token requests', async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const provider = new OAuthClientCredentialsTokenProvider(baseOAuth, {
    fetchImpl: async () => {
      calls += 1;
      await gate;
      return jsonResponse({ access_token: 'shared-tok', expires_in: 300 });
    },
  });

  const p1 = provider.getToken();
  const p2 = provider.getToken();
  const p3 = provider.getToken();
  assert.equal(calls, 1);
  release();
  assert.deepEqual(await Promise.all([p1, p2, p3]), ['shared-tok', 'shared-tok', 'shared-tok']);
  assert.equal(calls, 1);
});

test('invalidate(failedToken) clears only matching cached token', async () => {
  let seq = 0;
  const provider = new OAuthClientCredentialsTokenProvider(baseOAuth, {
    fetchImpl: async () => {
      seq += 1;
      return jsonResponse({ access_token: `tok-${seq}`, expires_in: 300 });
    },
  });

  const t1 = await provider.getToken();
  assert.equal(t1, 'tok-1');
  provider.invalidate('tok-1');
  const t2 = await provider.getToken();
  assert.equal(t2, 'tok-2');

  // Stale invalidation from a concurrent caller using tok-1 must not wipe tok-2.
  provider.invalidate('tok-1');
  assert.equal(await provider.getToken(), 'tok-2');
  assert.equal(seq, 2);
});

test('token endpoint errors never leak client_secret or access_token', async () => {
  const leakedToken = 'eyJ.fake.access-token-value';

  // 1. HTTP 401 with secret/token echoed in error_description.
  const p1 = new OAuthClientCredentialsTokenProvider(baseOAuth, {
    fetchImpl: async () =>
      jsonResponse(
        {
          error: 'invalid_client',
          error_description: `bad secret ${CLIENT_SECRET} token ${leakedToken}`,
        },
        401,
      ),
  });
  await assert.rejects(
    () => p1.getToken(),
    error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /HTTP 401: invalid_client/);
      assert.equal(error.message.includes(CLIENT_SECRET), false);
      assert.equal(error.message.includes(leakedToken), false);
      return true;
    },
  );

  // 2. Network failure containing secret in cause message.
  const p2 = new OAuthClientCredentialsTokenProvider(baseOAuth, {
    fetchImpl: async () => {
      throw new Error(`socket failed with ${CLIENT_SECRET}`);
    },
  });
  await assert.rejects(
    () => p2.getToken(),
    error => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(CLIENT_SECRET), false);
      return true;
    },
  );

  // 3. Static provider factory compatibility.
  const staticProvider = createLlmAuthProvider({
    baseUrl: 'https://llm.example.com/v1',
    apiKey: 'static-key',
    model: 'm',
  });
  assert.equal(staticProvider.supportsRefresh, false);
  assert.equal(await staticProvider.getToken(), 'static-key');
});
