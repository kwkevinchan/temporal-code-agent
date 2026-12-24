import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { causeMessageOf, messageOf } from './errorMessage';

test('causeMessageOf unwraps Temporal ActivityFailure cause chain', () => {
  const leaf = new Error(
    'No live sandbox workers found via Temporal DescribeTaskQueue or DNS "tca-scale-temporal-code-agent-sandbox"',
  );
  const wrapped = Object.assign(new Error('Activity task failed'), { cause: leaf });
  assert.equal(messageOf(wrapped), 'Activity task failed');
  assert.equal(
    causeMessageOf(wrapped),
    'No live sandbox workers found via Temporal DescribeTaskQueue or DNS "tca-scale-temporal-code-agent-sandbox"',
  );
});
