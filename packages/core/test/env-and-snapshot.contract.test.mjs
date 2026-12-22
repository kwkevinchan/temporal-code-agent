import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { loadKeycloakTokenExchangeConfig } from '@temporal-code-agent/auth-keycloak';
import {
  DEFAULT_MAX_PATCH_BYTES,
  parseMaxPatchBytes,
  parseSandboxShard,
  parseSnapshotMaxBytes,
  parseUpsertSearchAttributes,
  repoMemoryEnabled,
} from '@temporal-code-agent/core/config';
import {
  DEFAULT_DELEGATION_RESULT_ACTION_ID,
  DEFAULT_DELEGATION_RESULT_PLUGIN_ID,
  parseDelegationConfig,
} from '@temporal-code-agent/core/delegationActivities';
import { DEFAULT_MAX_CONCURRENT_PER_USER } from '@temporal-code-agent/core/delegationTypes';
import { loadCoreTokenExchangeConfig } from '@temporal-code-agent/core/tokenExchange';
import {
  DEFAULT_WORKSPACE_IDLE_TTL_DAYS,
  DEFAULT_WORKSPACE_LEASE_HEARTBEAT_MS,
  DEFAULT_WORKSPACE_LEASE_TTL_MS,
  DEFAULT_WORKSPACE_MAX_LIFETIME_DAYS,
  DEFAULT_WORKSPACE_TOMBSTONE_DAYS,
  parseWorkspaceConfig,
} from '@temporal-code-agent/core/workspace';
import { unpackWorkspaceSnapshot } from './contractHarness.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

test('environment variable parser defaults match contract', () => {
  assert.equal(parseSandboxShard(undefined), 0);
  assert.equal(parseMaxPatchBytes(undefined), DEFAULT_MAX_PATCH_BYTES);
  assert.equal(parseSnapshotMaxBytes(undefined), DEFAULT_MAX_PATCH_BYTES);
  assert.equal(parseUpsertSearchAttributes(undefined), true);
  assert.equal(repoMemoryEnabled({}), false);

  assert.deepEqual(parseWorkspaceConfig({}), {
    idleTtlMs: DEFAULT_WORKSPACE_IDLE_TTL_DAYS * DAY_MS,
    maxLifetimeMs: DEFAULT_WORKSPACE_MAX_LIFETIME_DAYS * DAY_MS,
    tombstoneTtlMs: DEFAULT_WORKSPACE_TOMBSTONE_DAYS * DAY_MS,
    leaseTtlMs: DEFAULT_WORKSPACE_LEASE_TTL_MS,
    leaseHeartbeatMs: DEFAULT_WORKSPACE_LEASE_HEARTBEAT_MS,
    maxSnapshotBytes: DEFAULT_MAX_PATCH_BYTES,
  });

  assert.deepEqual(parseDelegationConfig({}), {
    resultPluginId: DEFAULT_DELEGATION_RESULT_PLUGIN_ID,
    resultActionId: DEFAULT_DELEGATION_RESULT_ACTION_ID,
    maxConcurrentPerUser: DEFAULT_MAX_CONCURRENT_PER_USER,
  });

  assert.equal(loadCoreTokenExchangeConfig({}), undefined);
  assert.equal(loadKeycloakTokenExchangeConfig({}), undefined);
});

test('version 1 snapshot envelopes round-trip git and scratch golden fixtures and reject invalid payloads', () => {
  const gitEnvelope = {
    version: 1,
    kind: 'git',
    repo: 'org/repo',
    baseBranch: 'main',
    baseCommit: '0123456789abcdef0123456789abcdef01234567',
    diffBase64: Buffer.from('diff --git a/a.txt b/a.txt\n').toString('base64'),
    opencodeSession: {
      sessionId: 'sess-git',
      exportJson: '{"id":"sess-git"}',
    },
    createdAt: 1700000000000,
  };
  assert.deepEqual(
    unpackWorkspaceSnapshot(gzipSync(Buffer.from(JSON.stringify(gitEnvelope), 'utf8'))),
    gitEnvelope,
  );

  const scratchEnvelope = {
    version: 1,
    kind: 'scratch',
    files: [
      {
        path: 'notes/summary.txt',
        mode: 0o644,
        contentBase64: Buffer.from('hello scratch\n').toString('base64'),
      },
    ],
    opencodeSession: {
      sessionId: 'sess-scratch',
      exportJson: '{"id":"sess-scratch"}',
    },
    createdAt: 1700000000001,
  };
  assert.deepEqual(
    unpackWorkspaceSnapshot(gzipSync(Buffer.from(JSON.stringify(scratchEnvelope), 'utf8'))),
    scratchEnvelope,
  );

  // Non-gzip input must be rejected
  assert.throws(() => unpackWorkspaceSnapshot(Buffer.from('not-gzip', 'utf8')));

  // Missing version: 1 must be rejected
  assert.throws(
    () =>
      unpackWorkspaceSnapshot(
        gzipSync(Buffer.from(JSON.stringify({ kind: 'git', createdAt: 1 }), 'utf8')),
      ),
    /invalid workspace snapshot envelope/,
  );

  // Invalid version must be rejected
  assert.throws(
    () =>
      unpackWorkspaceSnapshot(
        gzipSync(Buffer.from(JSON.stringify({ version: 2, kind: 'git', createdAt: 1 }), 'utf8')),
      ),
    /invalid workspace snapshot envelope/,
  );

  // Invalid kind must be rejected
  assert.throws(
    () =>
      unpackWorkspaceSnapshot(
        gzipSync(Buffer.from(JSON.stringify({ version: 1, kind: 'tar', createdAt: 1 }), 'utf8')),
      ),
    /invalid workspace snapshot envelope/,
  );
});
