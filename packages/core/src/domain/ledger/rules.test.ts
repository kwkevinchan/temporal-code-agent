import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { normalizeRepoGrantDecision } from './rules';

test('only the exact value granted is a repository grant', () => {
  assert.equal(normalizeRepoGrantDecision('granted'), 'granted');
  for (const value of ['rejected', 'approved', '', 'Granted', 'GRANTED', ' granted', null, undefined, true]) {
    assert.equal(normalizeRepoGrantDecision(value), 'rejected', JSON.stringify(value));
  }
});
