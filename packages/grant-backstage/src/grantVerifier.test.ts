import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ApplicationFailure } from '@temporalio/activity';
import { orchestratorActivities } from '@temporal-code-agent/core/activities';
import {
  createGrantVerifierFromEnv,
  DEFAULT_GRANT_ACTION,
  DEFAULT_GRANT_AUDIENCE,
  withReplayProtection,
} from '@temporal-code-agent/core/grant';
import { BackstageGrantVerifier } from './grantVerifier';
import {
  mintV1AsyncTaskGrant as mintAsyncTaskGrant,
  verifyV1AsyncTaskGrant,
  type AsyncTaskGrantClaims,
} from './v1Grant';

const SECRET = '0123456789abcdef0123456789abcdef';
const OTHER_SECRET = 'fedcba9876543210fedcba9876543210';
const BASE_TIME = new Date('2026-12-12T00:00:00.000Z');

function makeClaims(
  overrides: Partial<AsyncTaskGrantClaims> = {},
): AsyncTaskGrantClaims {
  return {
    jti: 'jti-1',
    taskId: 'wf-1',
    requestedBy: 'user:default/alice',
    approvedBy: 'user:default/bob',
    action: DEFAULT_GRANT_ACTION,
    audience: DEFAULT_GRANT_AUDIENCE,
    issuedAt: BASE_TIME.toISOString(),
    expiresAt: new Date(BASE_TIME.getTime() + 60_000).toISOString(),
    correlationId: 'corr-1',
    ...overrides,
  };
}

function makeBackstageVerifier(options: {
  secret?: string;
  allowWithoutGrant?: boolean;
  audience?: string;
  action?: string;
  now?: () => Date;
} = {}) {
  return withReplayProtection(
    new BackstageGrantVerifier({
      secret: options.secret,
      audience: options.audience,
      action: options.action,
      now: options.now,
    }),
    {
      allowWithoutGrant: options.allowWithoutGrant,
      now: options.now,
    },
  );
}

async function assertNonRetryableGrantError(
  promise: Promise<unknown>,
  expectedMessage: string,
) {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure, 'expected ApplicationFailure');
    assert.equal(err.nonRetryable, true);
    assert.equal(err.type, 'InvalidGrant');
    assert.equal(err.message, expectedMessage);
    assert.ok(!err.message.includes(SECRET), 'must not leak secret');
    return true;
  });
}

test('valid Backstage grant verifies and does not leak secret or raw token', async () => {
  let now = new Date(BASE_TIME.getTime() + 10_000);
  const verifier = makeBackstageVerifier({ secret: SECRET, now: () => now });
  const token = await mintAsyncTaskGrant({
    secret: SECRET,
    claims: makeClaims(),
  });

  const verified = await verifier.verify({
    grant: token,
    workflowId: 'wf-1',
    runId: 'run-1',
    requestedBy: 'user:default/alice',
    approvedBy: 'user:default/bob',
  });

  assert.deepEqual(verified, {
    verified: true,
    jti: 'jti-1',
    requestedBy: 'user:default/alice',
    approvedBy: 'user:default/bob',
    expiresAt: new Date(BASE_TIME.getTime() + 60_000).toISOString(),
  });
  const serialized = JSON.stringify(verified);
  assert.ok(!serialized.includes(SECRET));
  assert.ok(!serialized.includes(token));

  // Idempotent retry on the exact same (workflowId, runId) succeeds.
  now = new Date(BASE_TIME.getTime() + 20_000);
  const retried = await verifier.verify({
    grant: token,
    workflowId: 'wf-1',
    runId: 'run-1',
    requestedBy: 'user:default/alice',
    approvedBy: 'user:default/bob',
  });
  assert.equal(retried.verified, true);
});

test('forged signature is rejected as non-retryable grant: signature', async () => {
  const verifier = makeBackstageVerifier({
    secret: SECRET,
    now: () => new Date(BASE_TIME.getTime() + 1_000),
  });
  const forged = await mintAsyncTaskGrant({
    secret: OTHER_SECRET,
    claims: makeClaims(),
  });

  await assertNonRetryableGrantError(
    verifier.verify({
      grant: forged,
      workflowId: 'wf-1',
      runId: 'run-1',
      requestedBy: 'user:default/alice',
      approvedBy: 'user:default/bob',
    }),
    'grant: signature',
  );
});

test('expired grant is rejected as non-retryable grant: expired', async () => {
  const verifier = makeBackstageVerifier({
    secret: SECRET,
    now: () => new Date(BASE_TIME.getTime() + 61_000),
  });
  const token = await mintAsyncTaskGrant({
    secret: SECRET,
    claims: makeClaims(),
  });

  await assertNonRetryableGrantError(
    verifier.verify({
      grant: token,
      workflowId: 'wf-1',
      runId: 'run-1',
      requestedBy: 'user:default/alice',
      approvedBy: 'user:default/bob',
    }),
    'grant: expired',
  );
});

test('mismatched audience, action, requestedBy, approvedBy, taskId, or missing envelope is rejected as grant: binding', async () => {
  const verifier = makeBackstageVerifier({
    secret: SECRET,
    now: () => new Date(BASE_TIME.getTime() + 1_000),
  });
  const token = await mintAsyncTaskGrant({
    secret: SECRET,
    claims: makeClaims(),
  });

  // Wrong audience
  const wrongAudience = await mintAsyncTaskGrant({
    secret: SECRET,
    claims: makeClaims({ audience: 'other-worker' }),
  });
  await assertNonRetryableGrantError(
    verifier.verify({
      grant: wrongAudience,
      workflowId: 'wf-1',
      runId: 'run-1',
      requestedBy: 'user:default/alice',
      approvedBy: 'user:default/bob',
    }),
    'grant: binding',
  );

  // Wrong action
  const wrongAction = await mintAsyncTaskGrant({
    secret: SECRET,
    claims: makeClaims({ action: 'temporal:cancel-workflow' }),
  });
  await assertNonRetryableGrantError(
    verifier.verify({
      grant: wrongAction,
      workflowId: 'wf-1',
      runId: 'run-1',
      requestedBy: 'user:default/alice',
      approvedBy: 'user:default/bob',
    }),
    'grant: binding',
  );

  // Forged requestedBy in args.aiChat
  await assertNonRetryableGrantError(
    verifier.verify({
      grant: token,
      workflowId: 'wf-1',
      runId: 'run-1',
      requestedBy: 'user:default/mallory',
      approvedBy: 'user:default/bob',
    }),
    'grant: binding',
  );

  // Forged approvedBy in args.aiChat
  await assertNonRetryableGrantError(
    verifier.verify({
      grant: token,
      workflowId: 'wf-1',
      runId: 'run-1',
      requestedBy: 'user:default/alice',
      approvedBy: 'user:default/mallory',
    }),
    'grant: binding',
  );

  // Missing args.aiChat fields
  await assertNonRetryableGrantError(
    verifier.verify({
      grant: token,
      workflowId: 'wf-1',
      runId: 'run-1',
    }),
    'grant: binding',
  );

  // Wrong workflowId / taskId
  await assertNonRetryableGrantError(
    verifier.verify({
      grant: token,
      workflowId: 'wf-other',
      runId: 'run-1',
      requestedBy: 'user:default/alice',
      approvedBy: 'user:default/bob',
    }),
    'grant: binding',
  );
});

test('reusing the same jti on a second workflow run is rejected as grant: replay', async () => {
  let now = new Date(BASE_TIME.getTime() + 1_000);
  const verifier = makeBackstageVerifier({ secret: SECRET, now: () => now });
  const token = await mintAsyncTaskGrant({
    secret: SECRET,
    claims: makeClaims({ jti: 'jti-once' }),
  });

  const first = await verifier.verify({
    grant: token,
    workflowId: 'wf-1',
    runId: 'run-1',
    requestedBy: 'user:default/alice',
    approvedBy: 'user:default/bob',
  });
  assert.equal(first.verified, true);

  // Second run of the same workflowId with a new runId cannot replay the grant.
  now = new Date(BASE_TIME.getTime() + 5_000);
  await assertNonRetryableGrantError(
    verifier.verify({
      grant: token,
      workflowId: 'wf-1',
      runId: 'run-2',
      requestedBy: 'user:default/alice',
      approvedBy: 'user:default/bob',
    }),
    'grant: replay',
  );

  // Another grant minted with the same jti for a different workflowId is also blocked before expiry.
  const secondTokenSameJti = await mintAsyncTaskGrant({
    secret: SECRET,
    claims: makeClaims({ jti: 'jti-once', taskId: 'wf-2' }),
  });
  await assertNonRetryableGrantError(
    verifier.verify({
      grant: secondTokenSameJti,
      workflowId: 'wf-2',
      runId: 'run-1',
      requestedBy: 'user:default/alice',
      approvedBy: 'user:default/bob',
    }),
    'grant: replay',
  );
});

test('missing grant is denied by default and allowed only when allowWithoutGrant is enabled', async () => {
  const strict = makeBackstageVerifier({ secret: SECRET });
  await assertNonRetryableGrantError(
    strict.verify({ workflowId: 'wf-1', runId: 'run-1' }),
    'grant: missing',
  );

  const dev = makeBackstageVerifier({ allowWithoutGrant: true });
  const res = await dev.verify({ workflowId: 'wf-1', runId: 'run-1' });
  assert.deepEqual(res, { verified: false });
});

test('missing or short secret rejects without leaking configuration', async () => {
  const verifier = makeBackstageVerifier({ secret: 'short' });
  const token = await mintAsyncTaskGrant({
    secret: SECRET,
    claims: makeClaims(),
  });
  await assertNonRetryableGrantError(
    verifier.verify({
      grant: token,
      workflowId: 'wf-1',
      runId: 'run-1',
      requestedBy: 'user:default/alice',
      approvedBy: 'user:default/bob',
    }),
    'grant: secret not configured',
  );
});

test('createGrantVerifierFromEnv loads BackstageGrantVerifier via loadVerifier and wires into orchestratorActivities', async () => {
  const verifier = await createGrantVerifierFromEnv(
    { ASYNC_TASK_GRANT_SECRET: SECRET },
    {
      now: () => new Date(BASE_TIME.getTime() + 1_000),
      loadVerifier: async (env, { now }) =>
        new BackstageGrantVerifier({
          secret: env.ASYNC_TASK_GRANT_SECRET,
          audience: env.ASYNC_TASK_GRANT_AUDIENCE,
          now,
        }),
    },
  );
  const acts = orchestratorActivities(undefined, 'http://orchestrator:8080/v1', verifier);
  const token = await mintAsyncTaskGrant({
    secret: SECRET,
    claims: makeClaims({ jti: 'jti-act' }),
  });
  const res = await acts.verifyGrant({
    grant: token,
    workflowId: 'wf-1',
    runId: 'run-1',
    requestedBy: 'user:default/alice',
    approvedBy: 'user:default/bob',
  });
  assert.equal(res.verified, true);
});

test('verifies a golden v1 wire token byte-for-byte compatible with Backstage AI Chat', async () => {
  const wireSecret = 'test-grant-secret-that-is-at-least-32-chars-long';
  const wireClaims: AsyncTaskGrantClaims = {
    jti: 'jti-wire-v1',
    taskId: 'wf-1',
    requestedBy: 'user:default/alice',
    approvedBy: 'user:default/bob',
    action: 'temporal:start-workflow',
    audience: 'code-agent',
    issuedAt: '2026-04-01T00:00:00.000Z',
    expiresAt: '2026-04-01T00:01:00.000Z',
    correlationId: 'corr-wire-1',
  };
  const goldenToken =
    'v1.eyJhY3Rpb24iOiJ0ZW1wb3JhbDpzdGFydC13b3JrZmxvdyIsImFwcHJvdmVkQnkiOiJ1c2VyOmRlZmF1bHQvYm9iIiwiYXVkaWVuY2UiOiJjb2RlLWFnZW50IiwiY29ycmVsYXRpb25JZCI6ImNvcnItd2lyZS0xIiwiZXhwaXJlc0F0IjoiMjAyNi0wNC0wMVQwMDowMTowMC4wMDBaIiwiaXNzdWVkQXQiOiIyMDI2LTA0LTAxVDAwOjAwOjAwLjAwMFoiLCJqdGkiOiJqdGktd2lyZS12MSIsInJlcXVlc3RlZEJ5IjoidXNlcjpkZWZhdWx0L2FsaWNlIiwidGFza0lkIjoid2YtMSJ9.8KRyNlq-cK85oVXTuTuEr2aDbcW0CAIvoR1Y6x-Nkig';

  assert.equal(
    mintAsyncTaskGrant({ secret: wireSecret, claims: wireClaims }),
    goldenToken,
  );

  const verifier = makeBackstageVerifier({
    secret: wireSecret,
    audience: 'code-agent',
    now: () => new Date('2026-04-01T00:00:30.000Z'),
  });
  const verified = await verifier.verify({
    grant: goldenToken,
    workflowId: 'wf-1',
    runId: 'run-1',
    requestedBy: 'user:default/alice',
    approvedBy: 'user:default/bob',
  });
  assert.deepEqual(verified, {
    verified: true,
    jti: 'jti-wire-v1',
    requestedBy: 'user:default/alice',
    approvedBy: 'user:default/bob',
    expiresAt: '2026-04-01T00:01:00.000Z',
  });
});

test('verifyV1AsyncTaskGrant rejects malformed tokens, future issuedAt, excessive TTL, and checks signature before expiry', () => {
  const validNow = new Date(BASE_TIME.getTime() + 10_000);
  const binding = {
    audience: DEFAULT_GRANT_AUDIENCE,
    action: DEFAULT_GRANT_ACTION,
    taskId: 'wf-1',
    requestedBy: 'user:default/alice',
    approvedBy: 'user:default/bob',
  };

  // Wrong version / missing segments / invalid base64url
  assert.deepEqual(
    verifyV1AsyncTaskGrant({ secret: SECRET, token: 'v2.abc.def', now: validNow, binding }),
    { ok: false, reason: 'malformed' },
  );
  assert.deepEqual(
    verifyV1AsyncTaskGrant({ secret: SECRET, token: 'v1.onlytwo', now: validNow, binding }),
    { ok: false, reason: 'malformed' },
  );
  assert.deepEqual(
    verifyV1AsyncTaskGrant({ secret: SECRET, token: 'v1.not+base64.sig', now: validNow, binding }),
    { ok: false, reason: 'malformed' },
  );

  // Forged signature on an expired, wrong-audience token still returns 'signature' first
  const forgedExpired = mintAsyncTaskGrant({
    secret: OTHER_SECRET,
    claims: makeClaims({ audience: 'other-worker' }),
  });
  assert.deepEqual(
    verifyV1AsyncTaskGrant({
      secret: SECRET,
      token: forgedExpired,
      now: new Date(BASE_TIME.getTime() + 120_000),
      binding,
    }),
    { ok: false, reason: 'signature' },
  );

  // Future issuedAt beyond 60s clock skew is rejected as malformed
  const futureToken = mintAsyncTaskGrant({
    secret: SECRET,
    claims: makeClaims({
      issuedAt: new Date(BASE_TIME.getTime() + 120_000).toISOString(),
      expiresAt: new Date(BASE_TIME.getTime() + 180_000).toISOString(),
    }),
  });
  assert.deepEqual(
    verifyV1AsyncTaskGrant({ secret: SECRET, token: futureToken, now: BASE_TIME, binding }),
    { ok: false, reason: 'malformed' },
  );

  // Hand-signed token with TTL > 300s is rejected as malformed
  const { createHmac } = require('node:crypto');
  const overTtlPayload = Buffer.from(
    JSON.stringify(
      makeClaims({
        expiresAt: new Date(BASE_TIME.getTime() + 301_000).toISOString(),
      }),
    ),
    'utf8',
  );
  const overTtlSig = createHmac('sha256', Buffer.from(SECRET, 'utf8'))
    .update(overTtlPayload)
    .digest()
    .toString('base64url');
  const overTtlToken = `v1.${overTtlPayload.toString('base64url')}.${overTtlSig}`;
  assert.deepEqual(
    verifyV1AsyncTaskGrant({ secret: SECRET, token: overTtlToken, now: validNow, binding }),
    { ok: false, reason: 'malformed' },
  );
});

