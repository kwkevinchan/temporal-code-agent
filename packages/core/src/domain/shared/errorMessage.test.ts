import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { messageOf, rootCauseMessageOf } from './errorMessage';

test('rootCauseMessageOf unwraps Temporal ActivityFailure cause chain', () => {
  const leaf = new Error(
    'No live sandbox workers found via Temporal DescribeTaskQueue or DNS "tca-scale-temporal-code-agent-sandbox"',
  );
  const wrapped = Object.assign(new Error('Activity task failed'), { cause: leaf });
  assert.equal(messageOf(wrapped), 'Activity task failed');
  assert.equal(
    rootCauseMessageOf(wrapped),
    'No live sandbox workers found via Temporal DescribeTaskQueue or DNS "tca-scale-temporal-code-agent-sandbox"',
  );
});

test('rootCauseMessageOf redacts credentials and truncates long messages', () => {
  const withSecret = Object.assign(new Error('Activity task failed'), {
    cause: new Error('upstream failed with Bearer supersecrettoken12345 and api_key=abc12345'),
  });
  const sanitized = rootCauseMessageOf(withSecret);
  assert.doesNotMatch(sanitized, /supersecrettoken12345|abc12345/);
  assert.match(sanitized, /Bearer \[REDACTED\]/);
  assert.match(sanitized, /api_key=\[REDACTED\]/);

  const long = new Error('x'.repeat(600));
  const truncated = rootCauseMessageOf(long, 50);
  assert.equal(truncated.length, 50);
  assert.ok(truncated.endsWith('...'));
});
