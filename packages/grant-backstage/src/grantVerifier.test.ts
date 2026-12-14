import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ApplicationFailure } from '@temporalio/activity';
import {
  mintAsyncTaskGrant,
  type AsyncTaskGrantClaims,
} from '@kwkevinchan/backstage-plugin-ai-chat-common';
import { orchestratorActivities } from '@temporal-code-agent/core/activities';
import {
  createGrantVerifierFromEnv,
  DEFAULT_GRANT_ACTION,
  DEFAULT_GRANT_AUDIENCE,
  withReplayProtection,
} from '@temporal-code-agent/core/grant';
import { BackstageGrantVerifier } from './grantVerifier';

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
