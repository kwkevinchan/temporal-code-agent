import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { formatOpenCodeError, openCodeErrors, parseOpenCode } from './opencode';

const line = (event: object) => JSON.stringify(event);

// Captured from `opencode run --format json` (opencode-ai@1.19.6) against a local HTTP stub.
const OPENCODE_403_LINE =
  '{"type":"error","timestamp":1797588977588,"sessionID":"ses_d7758ff20ffedp8Q51pQpH66Pd","error":{"name":"APIError","data":{"message":"token limit of 1000 reached for this run","statusCode":403,"isRetryable":false,"responseHeaders":{"content-type":"application/json"},"responseBody":"{\\"error\\":{\\"code\\":\\"token_limit_reached\\",\\"message\\":\\"token limit of 1000 reached for this run\\"}}","metadata":{"url":"http://127.0.0.1:44327/v1/chat/completions"}}}}';

const OPENCODE_401_LINE =
  '{"type":"error","timestamp":1797588981210,"sessionID":"ses_d7758f11bffefSjswYK8dKrlnQ","error":{"name":"APIError","data":{"message":"unknown key","statusCode":401,"isRetryable":false,"responseHeaders":{"content-type":"application/json"},"responseBody":"{\\"error\\":{\\"message\\":\\"unknown key\\"}}","metadata":{"url":"http://127.0.0.1:44327/v1/chat/completions"}}}}';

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

test('extracts APIError statusCode, message, and upstream responseBody code from opencode JSON events', () => {
  const [err403] = openCodeErrors(OPENCODE_403_LINE);
  assert.deepEqual(err403, {
    name: 'APIError',
    statusCode: 403,
    code: 'token_limit_reached',
    message: 'token limit of 1000 reached for this run',
  });
  assert.equal(
    formatOpenCodeError(err403),
    'APIError (403, token_limit_reached): token limit of 1000 reached for this run',
  );

  const [err401] = openCodeErrors(`plain noise\n${OPENCODE_401_LINE}`);
  assert.deepEqual(err401, {
    name: 'APIError',
    statusCode: 401,
    message: 'unknown key',
  });
  assert.equal(formatOpenCodeError(err401), 'APIError (401): unknown key');
});

test('parseOpenCode includes error events when exiting without an answer', () => {
  assert.throws(
    () => parseOpenCode([line({ type: 'step_start' }), OPENCODE_401_LINE].join('\n')),
    /The agent finished without an answer: APIError \(401\): unknown key/,
  );
});
