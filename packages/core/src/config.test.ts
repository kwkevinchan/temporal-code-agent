import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  isAgentBranch,
  isMemoryBranch,
  parseLlmConfig,
  parseSandboxShard,
  parseUpsertSearchAttributes,
  repoMemoryEnabled,
  sandboxQueue,
} from './config';

test('rendezvous hashing distributes workspaces evenly across sandboxes', () => {
  const sandboxes = ['agent-sandbox-0', 'agent-sandbox-1', 'agent-sandbox-2', 'agent-sandbox-3'];
  const counts = new Map<string, number>(sandboxes.map(s => [s, 0]));
  const total = 1000;
  for (let i = 0; i < total; i++) {
    const picked = sandboxQueue(`workspace-${i}`, sandboxes);
    counts.set(picked, (counts.get(picked) ?? 0) + 1);
  }
  for (const [shard, count] of counts) {
    const ratio = count / total;
    assert.ok(
      ratio >= 0.2 && ratio <= 0.3,
      `expected ${shard} share near 0.25, got ${ratio.toFixed(3)} (${count}/${total})`,
    );
  }
});

test('adding or removing a sandbox only remaps workspaces on that sandbox', () => {
  const base = ['agent-sandbox-0', 'agent-sandbox-1', 'agent-sandbox-2'];
  const keys = Array.from({ length: 500 }, (_, i) => `tenant-repo-${i}`);
  const before = new Map(keys.map(k => [k, sandboxQueue(k, base)]));

  // Adding a 4th shard: every moved key MUST land on the new shard.
  const added = [...base, 'agent-sandbox-3'];
  let movedToNew = 0;
  for (const k of keys) {
    const next = sandboxQueue(k, added);
    if (next !== before.get(k)) {
      assert.equal(next, 'agent-sandbox-3', `key ${k} unexpectedly moved from ${before.get(k)} to ${next}`);
      movedToNew += 1;
    }
  }
  assert.ok(movedToNew > 50, 'some keys should migrate to the newly added sandbox');

  // Removing shard 1: ONLY keys that were on shard 1 may move.
  const removed = ['agent-sandbox-0', 'agent-sandbox-2'];
  for (const k of keys) {
    const prev = before.get(k)!;
    const next = sandboxQueue(k, removed);
    if (prev !== 'agent-sandbox-1') {
      assert.equal(next, prev, `key ${k} on surviving shard ${prev} must not move`);
    } else {
      assert.notEqual(next, 'agent-sandbox-1');
    }
  }
});

test('sandboxQueue is independent of input order and throws when empty', () => {
  const a = ['agent-sandbox-0', 'agent-sandbox-1', 'agent-sandbox-2'];
  const b = ['agent-sandbox-2', 'agent-sandbox-0', 'agent-sandbox-1'];
  for (let i = 0; i < 50; i++) {
    assert.equal(sandboxQueue(`ws-${i}`, a), sandboxQueue(`ws-${i}`, b));
  }
  assert.throws(() => sandboxQueue('ws-1', []), /No live sandboxes/);
});

test('parseSandboxShard accepts non-negative integers and rejects invalid values', () => {
  assert.equal(parseSandboxShard(undefined), 0);
  assert.equal(parseSandboxShard(''), 0);
  assert.equal(parseSandboxShard('0'), 0);
  assert.equal(parseSandboxShard('7'), 7);
  for (const bad of ['-1', '1.5', 'abc', ' 1', '1 ']) {
    assert.throws(() => parseSandboxShard(bad), /SANDBOX_SHARD/, bad);
  }
});

test('parseLlmConfig requires LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL with no defaults', () => {
  assert.deepEqual(
    parseLlmConfig({
      LLM_BASE_URL: ' https://llm.example.com/v1 ',
      LLM_API_KEY: ' sk-test-fake-key ',
      LLM_MODEL: ' example/model-1 ',
    }),
    {
      baseUrl: 'https://llm.example.com/v1',
      apiKey: 'sk-test-fake-key',
      model: 'example/model-1',
    },
  );

  assert.throws(
    () => parseLlmConfig({}),
    /LLM_BASE_URL.*LLM_API_KEY.*LLM_MODEL/,
  );

  assert.throws(
    () => parseLlmConfig({ LLM_API_KEY: 'k', LLM_MODEL: 'm' }),
    /Missing required LLM environment variable\(s\): LLM_BASE_URL$/,
  );

  assert.throws(
    () => parseLlmConfig({ LLM_BASE_URL: 'https://llm.example.com/v1', LLM_MODEL: 'm' }),
    /Missing required LLM environment variable\(s\): LLM_API_KEY$/,
  );

  assert.throws(
    () => parseLlmConfig({ LLM_BASE_URL: 'https://llm.example.com/v1', LLM_API_KEY: 'k', LLM_MODEL: '   ' }),
    /Missing required LLM environment variable\(s\): LLM_MODEL$/,
  );
});

test('parseUpsertSearchAttributes defaults on and treats false/off/0/no as off', () => {
  assert.equal(parseUpsertSearchAttributes(undefined), true);
  assert.equal(parseUpsertSearchAttributes(''), true);
  assert.equal(parseUpsertSearchAttributes('true'), true);
  assert.equal(parseUpsertSearchAttributes('false'), false);
  assert.equal(parseUpsertSearchAttributes('OFF'), false);
  assert.equal(parseUpsertSearchAttributes('0'), false);
  assert.equal(parseUpsertSearchAttributes('no'), false);
});

test('isAgentBranch accepts code-agent/* names and rejects traversal or other prefixes', () => {
  assert.equal(isAgentBranch('code-agent/billing-1'), true);
  assert.equal(isAgentBranch('code-agent/ws/task'), true);
  assert.equal(isAgentBranch('main'), false);
  assert.equal(isAgentBranch('code-agent/../x'), false);
  assert.equal(isAgentBranch('code-agent/'), false);
});

test('isMemoryBranch matches reserved memory branches only', () => {
  assert.equal(isMemoryBranch('code-agent/memory'), true);
  assert.equal(isMemoryBranch('code-agent/memory-foo'), true);
  assert.equal(isMemoryBranch('code-agent/memory/foo'), true);
  assert.equal(isMemoryBranch('code-agent/billing-1'), false);
  assert.equal(isMemoryBranch('main'), false);
});

test('repoMemoryEnabled is off unless true/1/on/yes', () => {
  assert.equal(repoMemoryEnabled({}), false);
  assert.equal(repoMemoryEnabled({ REPO_MEMORY_ENABLED: '' }), false);
  assert.equal(repoMemoryEnabled({ REPO_MEMORY_ENABLED: 'false' }), false);
  assert.equal(repoMemoryEnabled({ REPO_MEMORY_ENABLED: 'true' }), true);
  assert.equal(repoMemoryEnabled({ REPO_MEMORY_ENABLED: '1' }), true);
  assert.equal(repoMemoryEnabled({ REPO_MEMORY_ENABLED: 'ON' }), true);
  assert.equal(repoMemoryEnabled({ REPO_MEMORY_ENABLED: ' yes ' }), true);
});
