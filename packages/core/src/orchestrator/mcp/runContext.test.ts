import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createMemoryOrchestratorStores } from '../store';
import { resolveTrigger, runContextFromStore } from './runContext';

test('the trigger comes only from a ticket; without one every run is automatic', async () => {
  assert.equal(resolveTrigger(), 'automatic');
  assert.equal(resolveTrigger({}), 'automatic');
  assert.equal(resolveTrigger({ ticketTrigger: 'model' }), 'model');
  assert.equal(resolveTrigger({ ticketTrigger: 'user' }), 'user');

  const stores = createMemoryOrchestratorStores();
  const source = runContextFromStore(stores.mcpRuns);
  await stores.mcpRuns.register({ runId: 'wf/v', initiator: 'user:default/alice', verified: true, upstreams: ['docs'], ttlMs: 60_000 });
  await stores.mcpRuns.register({ runId: 'wf/u', initiator: 'user:default/mallory', verified: false, upstreams: [], ttlMs: 60_000 });
  assert.deepEqual(await source.get('wf/v'), { initiator: 'user:default/alice', verified: true, trigger: 'automatic', upstreams: ['docs'] });
  // Even if an unverified initiator reached the store, it is not exposed.
  assert.deepEqual(await source.get('wf/u'), { initiator: null, verified: false, trigger: 'automatic', upstreams: [] });
  assert.equal(await source.get('wf/missing'), undefined);
});
