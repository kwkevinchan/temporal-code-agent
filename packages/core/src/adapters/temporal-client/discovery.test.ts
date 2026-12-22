import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { discoverLiveSandboxes } from './discovery';

test('discoverLiveSandboxes uses Temporal DescribeTaskQueue and ignores stale pollers', async () => {
  const nowMs = 1_700_000_000_000;
  const pollersByQueue: Record<string, { lastAccessTime?: { seconds: number } }[]> = {
    'agent-sandbox-0': [{ lastAccessTime: { seconds: Math.floor((nowMs - 5_000) / 1000) } }],
    // Stale poller (>120s ago) should be ignored.
    'agent-sandbox-1': [{ lastAccessTime: { seconds: Math.floor((nowMs - 180_000) / 1000) } }],
    'agent-sandbox-2': [{ lastAccessTime: { seconds: Math.floor((nowMs - 10_000) / 1000) } }],
  };

  const found = await discoverLiveSandboxes({
    namespace: 'default',
    now: () => nowMs,
    describeTaskQueue: async req => ({ pollers: pollersByQueue[req.taskQueue.name] ?? [] }),
    dnsHost: '',
  });
  assert.deepEqual(found, ['agent-sandbox-0', 'agent-sandbox-2']);
});

test('discoverLiveSandboxes falls back to headless Service DNS with PTR shard extraction', async () => {
  const found = await discoverLiveSandboxes({
    describeTaskQueue: async () => {
      throw new Error('temporal unavailable');
    },
    dnsHost: 'sandbox',
    dns: {
      resolve4: async () => ['10.0.0.10', '10.0.0.12'],
      reverse: async ip =>
        ip === '10.0.0.10'
          ? ['sandbox-0.sandbox.code-agent.svc.cluster.local']
          : ['sandbox-2.sandbox.code-agent.svc.cluster.local'],
    },
  });
  assert.deepEqual(found, ['agent-sandbox-0', 'agent-sandbox-2']);
});

test('discoverLiveSandboxes reads shards from release-prefixed StatefulSet pod names', async () => {
  const found = await discoverLiveSandboxes({
    describeTaskQueue: async () => ({ pollers: [] }),
    dnsHost: 'agent-temporal-code-agent-sandbox',
    dns: {
      resolve4: async () => ['10.0.0.11', '10.0.0.13'],
      reverse: async ip =>
        ip === '10.0.0.11'
          ? ['agent-temporal-code-agent-sandbox-3.agent-temporal-code-agent-sandbox.ns.svc.cluster.local']
          : ['agent-temporal-code-agent-sandbox-1.agent-temporal-code-agent-sandbox.ns.svc.cluster.local'],
    },
  });
  assert.deepEqual(found, ['agent-sandbox-1', 'agent-sandbox-3']);
});

test('discoverLiveSandboxes ignores sandbox-N outside the pod hostname', async () => {
  const found = await discoverLiveSandboxes({
    describeTaskQueue: async () => ({ pollers: [] }),
    dnsHost: 'sandbox',
    dns: {
      resolve4: async () => ['10.0.0.11'],
      reverse: async () => ['10-0-0-11.svc.team-sandbox-2.svc.cluster.local'],
    },
  });
  assert.deepEqual(found, ['agent-sandbox-0']);
});

test('discoverLiveSandboxes falls back to 0..N-1 when DNS has no StatefulSet PTR', async () => {
  const found = await discoverLiveSandboxes({
    describeTaskQueue: async () => ({ pollers: [] }),
    dnsHost: 'sandbox',
    dns: {
      resolve4: async () => ['172.18.0.5', '172.18.0.6'],
      reverse: async () => {
        throw new Error('ENOTFOUND');
      },
    },
  });
  assert.deepEqual(found, ['agent-sandbox-0', 'agent-sandbox-1']);
});

test('discoverLiveSandboxes throws a clear error when no sandboxes are alive', async () => {
  await assert.rejects(
    discoverLiveSandboxes({
      describeTaskQueue: async () => ({ pollers: [] }),
      dnsHost: 'sandbox',
      dns: {
        resolve4: async () => {
          throw new Error('ENOTFOUND');
        },
        reverse: async () => [],
      },
    }),
    /No live sandbox workers found/,
  );
});
