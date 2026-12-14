import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseOpenCode } from './opencode';

const line = (event: object) => JSON.stringify(event);

test('the answer is the text after the last tool call', () => {
  const out = [
    line({ type: 'step_start' }),
    line({ type: 'text', part: { text: 'Let me look.' } }),
    line({ type: 'tool_use', part: { tool: 'grep' } }),
    line({ type: 'text', part: { text: 'It is in index.js.' } }),
    'not json',
    line({ type: 'step_finish' }),
  ].join('\n');
  assert.equal(parseOpenCode(out), 'It is in index.js.');
});

test('no answer is an error', () => {
  assert.throws(() => parseOpenCode(line({ type: 'tool_use' })), /without an answer/);
});
