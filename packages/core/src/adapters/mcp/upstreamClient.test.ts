import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { McpUpstreamClient, UpstreamCallError } from './upstreamClient';

const MAX_RESPONSE_BYTES = 200;

/** A response as a custom `fetchImpl` may build it: readable, but without a body stream. */
function unstreamed(text: string, status = 200): Response {
  const response = new Response(status === 204 ? null : text, {
    status,
    headers: { 'content-type': 'application/json' },
  });
  Object.defineProperty(response, 'body', { value: null });
  return response;
}

function clientFor(toolText: string): McpUpstreamClient {
  const fetchImpl = async (_url: unknown, init?: RequestInit) => {
    const { id, method } = JSON.parse(String(init?.body)) as { id?: number; method: string };
    if (method === 'notifications/initialized') return unstreamed('', 204);
    const result = method === 'tools/call' ? { content: [{ type: 'text', text: toolText }] } : {};
    return unstreamed(JSON.stringify({ jsonrpc: '2.0', id, result }));
  };
  return new McpUpstreamClient({
    url: 'http://upstream.test/mcp',
    headers: {},
    timeoutMs: 5_000,
    maxResponseBytes: MAX_RESPONSE_BYTES,
    fetchImpl: fetchImpl as typeof fetch,
  });
}

test('reads a response that has no body stream', async () => {
  const result = await clientFor('héllo').callTool('echo', {});
  assert.deepEqual(result.content, [{ type: 'text', text: 'héllo' }]);
  assert.equal(result.isError, false);
  assert.equal(result.bytes, Buffer.byteLength('{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"héllo"}]}}'));
});

test('applies the byte limit to a response that has no body stream', async () => {
  await assert.rejects(clientFor('x'.repeat(MAX_RESPONSE_BYTES)).callTool('echo', {}), (error: UpstreamCallError) => {
    assert.equal(error.kind, 'too_large');
    assert.equal(error.bytes, MAX_RESPONSE_BYTES + 1);
    return true;
  });
});
