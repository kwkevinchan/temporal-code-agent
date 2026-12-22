import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ApplicationFailure } from '@temporalio/activity';
import { orchestratorActivities } from '../../orchestrator/activities';
import {
  createDefaultGrantVerifier,
  createGrantVerifierFromEnv,
  withReplayProtection,
  type GrantVerifier,
} from './grantEnv';

const BASE_TIME = new Date('2026-12-12T00:00:00.000Z');

async function assertNonRetryableGrantError(
  promise: Promise<unknown>,
  expectedMessage: string,
) {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure, 'expected ApplicationFailure');
    assert.equal(err.nonRetryable, true);
    assert.equal(err.type, 'InvalidGrant');
    assert.equal(err.message, expectedMessage);
    return true;
  });
}

test('custom GrantVerifier plugs into orchestratorActivities and withReplayProtection enforces jti replay protection', async () => {
  let now = new Date(BASE_TIME.getTime() + 1_000);
  const expiresAt = new Date(BASE_TIME.getTime() + 60_000).toISOString();

  const customVerifier: GrantVerifier = {
    async verify(input) {
      if (!input.grant?.startsWith('custom:')) {
        throw ApplicationFailure.nonRetryable('grant: invalid custom token', 'InvalidGrant');
      }
      const jti = input.grant.slice('custom:'.length);
      return {
        verified: true,
        jti,
        requestedBy: input.requestedBy ?? 'user:default/alice',
        approvedBy: input.approvedBy ?? 'user:default/bob',
        expiresAt,
      };
    },
  };

  const guarded = withReplayProtection(customVerifier, { now: () => now });
  const acts = orchestratorActivities(undefined, 'http://orchestrator:8080/v1', guarded);

  const first = await acts.verifyGrant({
    grant: 'custom:jti-custom-1',
    workflowId: 'wf-1',
    runId: 'run-1',
    requestedBy: 'user:default/alice',
    approvedBy: 'user:default/bob',
  });
  assert.deepEqual(first, {
    verified: true,
    jti: 'jti-custom-1',
    requestedBy: 'user:default/alice',
    approvedBy: 'user:default/bob',
    expiresAt,
  });

  // Same (workflowId, runId) retry is idempotent.
  now = new Date(BASE_TIME.getTime() + 10_000);
  const retried = await acts.verifyGrant({
    grant: 'custom:jti-custom-1',
    workflowId: 'wf-1',
    runId: 'run-1',
  });
  assert.equal(retried.verified, true);

  // Reusing the same jti on a different runId is blocked by the shared wrapper.
  await assertNonRetryableGrantError(
    acts.verifyGrant({
      grant: 'custom:jti-custom-1',
      workflowId: 'wf-1',
      runId: 'run-2',
    }),
    'grant: replay',
  );

  // Reusing the same jti on a different workflowId is also blocked before expiry.
  await assertNonRetryableGrantError(
    acts.verifyGrant({
      grant: 'custom:jti-custom-1',
      workflowId: 'wf-2',
      runId: 'run-1',
    }),
    'grant: replay',
  );

  // Invalid token rejected by custom verifier.
  await assertNonRetryableGrantError(
    acts.verifyGrant({
      grant: 'bad-token',
      workflowId: 'wf-3',
      runId: 'run-1',
    }),
    'grant: invalid custom token',
  );
});

test('withReplayProtection handles allowWithoutGrant and prunes expired jti entries', async () => {
  let now = new Date(BASE_TIME.getTime() + 1_000);
  const custom: GrantVerifier = {
    async verify(input) {
      return {
        verified: true,
        jti: input.grant!,
        requestedBy: 'user:default/alice',
        approvedBy: 'user:default/alice',
        expiresAt: new Date(BASE_TIME.getTime() + 5_000).toISOString(),
      };
    },
  };

  const strict = withReplayProtection(custom, { now: () => now });
  await assertNonRetryableGrantError(
    strict.verify({ workflowId: 'wf-1', runId: 'run-1' }),
    'grant: missing',
  );

  const permissive = withReplayProtection(custom, {
    allowWithoutGrant: true,
    now: () => now,
  });
  assert.deepEqual(
    await permissive.verify({ workflowId: 'wf-1', runId: 'run-1' }),
    { verified: false },
  );

  // Consume jti, then advance past expiry and confirm the pruned jti is no longer tracked.
  await permissive.verify({ grant: 'jti-exp', workflowId: 'wf-1', runId: 'run-1' });
  now = new Date(BASE_TIME.getTime() + 10_000);
  const afterExpiry = await permissive.verify({
    grant: 'jti-exp',
    workflowId: 'wf-2',
    runId: 'run-2',
  });
  assert.equal(afterExpiry.verified, true);
});

test('createDefaultGrantVerifier and createGrantVerifierFromEnv work without optional Backstage package when no secret is set', async () => {
  const strict = createDefaultGrantVerifier();
  await assertNonRetryableGrantError(
    strict.verify({ workflowId: 'wf-1', runId: 'run-1' }),
    'grant: missing',
  );
  await assertNonRetryableGrantError(
    strict.verify({ grant: 'some-token', workflowId: 'wf-1', runId: 'run-1' }),
    'grant: secret not configured',
  );

  const fromEnv = await createGrantVerifierFromEnv({ ALLOW_UNVERIFIED_RUNS: 'true' });
  assert.deepEqual(
    await fromEnv.verify({ workflowId: 'wf-1', runId: 'run-1' }),
    { verified: false },
  );
});

test('custom verifier returning verified:false when a grant is present is rejected as grant: unverified', async () => {
  const unverifiedAdapter: GrantVerifier = {
    async verify() {
      return { verified: false };
    },
  };

  const strict = withReplayProtection(unverifiedAdapter);
  const acts = orchestratorActivities(undefined, 'http://orchestrator:8080/v1', strict);
  await assertNonRetryableGrantError(
    acts.verifyGrant({
      grant: 'invalid-custom-token',
      workflowId: 'wf-1',
      runId: 'run-1',
    }),
    'grant: unverified',
  );

  // Even when allowWithoutGrant is enabled, a supplied grant that returns verified:false must fail closed.
  const permissive = withReplayProtection(unverifiedAdapter, { allowWithoutGrant: true });
  await assertNonRetryableGrantError(
    permissive.verify({
      grant: 'invalid-custom-token',
      workflowId: 'wf-1',
      runId: 'run-2',
    }),
    'grant: unverified',
  );
});
