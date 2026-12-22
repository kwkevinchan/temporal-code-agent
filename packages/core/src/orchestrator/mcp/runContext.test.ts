import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createMemoryOrchestratorStores } from '../../adapters/store-memory/memoryStores';
import { resolveTrigger, runContextFromStore } from './runContext';

test('the trigger comes only from a ticket; without one every run is automatic', async () => {
  assert.equal(resolveTrigger(), 'automatic');
  assert.equal(resolveTrigger({}), 'automatic');
  assert.equal(resolveTrigger({ ticketTrigger: 'model' }), 'model');
  assert.equal(resolveTrigger({ ticketTrigger: 'user' }), 'user');

  const stores = createMemoryOrchestratorStores();
  const source = runContextFromStore(stores.runs, stores.mcpRuns);
  await stores.runs.register({
    runId: 'wf/v',
    trigger: 'automatic',
    initiator: 'user:default/alice',
    verified: true,
    upstreams: ['docs'],
    maxTokens: 1_000,
    ttlMs: 60_000,
  });
  await stores.runs.register({
    runId: 'wf/u',
    trigger: 'automatic',
    initiator: 'user:default/mallory',
    verified: false,
    upstreams: [],
    maxTokens: 1_000,
    ttlMs: 60_000,
  });
  assert.deepEqual(await source.get('wf/v'), { initiator: 'user:default/alice', verified: true, trigger: 'automatic', upstreams: ['docs'] });
  // Even if an unverified initiator reached the store, it is not exposed.
  assert.deepEqual(await source.get('wf/u'), { initiator: null, verified: false, trigger: 'automatic', upstreams: [] });
  assert.equal(await source.get('wf/missing'), undefined);

  await stores.mcpRuns.register({
    runId: 'wf/legacy',
    initiator: 'user:default/old',
    verified: true,
    upstreams: ['notes'],
    ttlMs: 60_000,
  });
  assert.deepEqual(await source.get('wf/legacy'), {
    initiator: 'user:default/old',
    verified: true,
    trigger: 'automatic',
    upstreams: ['notes'],
  });
});
