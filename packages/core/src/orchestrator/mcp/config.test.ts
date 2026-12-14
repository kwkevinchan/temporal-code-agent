import { strict as assert } from 'node:assert';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deriveMcpPublicUrl, loadMcpGatewayConfig, parseMcpGatewayConfig, resolveRunUpstreams } from './config';

const docs = {
  name: 'docs',
  url: 'http://127.0.0.1/mcp',
  tools: ['search'],
  auth: { type: 'none' },
};

test('gateway config is strict and access lists must name real upstreams', () => {
  const loaded = parseMcpGatewayConfig({
    upstreams: [docs, { name: 'notes', url: 'https://notes.example/mcp', tools: ['read.item'], auth: { type: 'none' } }],
    access: {
      verified: ['docs'],
      unverified: [],
      byAction: { 'temporal:start-workflow': ['notes'] },
    },
  });
  assert.match(loaded.warnings[0], /byAction is not applied/);
  assert.deepEqual(loaded.config.access.byAction, { 'temporal:start-workflow': ['notes'] });
  // The grant has no action claim, so byAction is stored and ignored.
  assert.deepEqual(resolveRunUpstreams(loaded.config, true), ['docs']);
  assert.deepEqual(resolveRunUpstreams(loaded.config, false), []);

  const defaults = parseMcpGatewayConfig({ upstreams: [docs] });
  assert.deepEqual(resolveRunUpstreams(defaults.config, true), ['docs']);
  assert.deepEqual(resolveRunUpstreams(defaults.config, false), []);
  assert.equal(defaults.config.limits.maxCallsPerRun, 30);
  assert.equal(defaults.config.limits.maxResponseBytes, 16 * 1024);
  assert.equal(defaults.config.limits.maxRunBytes, 256 * 1024);
  assert.equal(defaults.config.limits.timeoutMs, 10_000);

  assert.throws(() => parseMcpGatewayConfig({ upstreams: [docs], vendor: 'x' }), /unknown field "vendor"/);
  assert.throws(() => parseMcpGatewayConfig({ upstreams: [{ ...docs, name: 'Bad' }] }), /name must match/);
  assert.throws(
    () => parseMcpGatewayConfig({ upstreams: [docs, { ...docs }] }),
    /duplicated/,
  );
  assert.throws(
    () => parseMcpGatewayConfig({ upstreams: [{ ...docs, url: 'http://user:secret@127.0.0.1/mcp' }] }),
    /must not include credentials/,
  );
  assert.throws(
    () => parseMcpGatewayConfig({ upstreams: [{ ...docs, tools: ['a__b'] }] }),
    /without "__"/,
  );
  assert.throws(
    () => parseMcpGatewayConfig({ upstreams: [docs], access: { verified: ['missing'], unverified: [] } }),
    /not a configured upstream/,
  );
  assert.throws(
    () => parseMcpGatewayConfig({ upstreams: [docs], limits: { timeoutMs: 999_999 } }),
    /timeoutMs/,
  );
});

test('static tokens are required at startup and token-exchange is rejected', () => {
  assert.throws(
    () =>
      parseMcpGatewayConfig({
        upstreams: [{ ...docs, auth: { type: 'static', tokenEnv: 'MCP_TOKEN_DOCS' } }],
      }),
    /MCP_TOKEN_DOCS is not set/,
  );
  const loaded = parseMcpGatewayConfig(
    { upstreams: [{ ...docs, auth: { type: 'static', tokenEnv: 'MCP_TOKEN_DOCS' } }] },
    { MCP_TOKEN_DOCS: 'static-token-value' },
  );
  assert.deepEqual(loaded.config.upstreams[0].auth, { type: 'static', tokenEnv: 'MCP_TOKEN_DOCS' });
  assert.throws(
    () =>
      parseMcpGatewayConfig({
        upstreams: [{ ...docs, auth: { type: 'token-exchange', tokenUrl: 'https://idp.example/token' } }],
      }),
    /auth type token-exchange is not supported yet/,
  );
  assert.throws(
    () => parseMcpGatewayConfig({ upstreams: [{ ...docs, auth: { type: 'other' } }] }),
    /not supported/,
  );
});

test('loadMcpGatewayConfig reads one of the env sources and is absent when unset', async () => {
  assert.equal(loadMcpGatewayConfig({}), undefined);
  assert.throws(
    () => loadMcpGatewayConfig({ MCP_UPSTREAMS: '{}', MCP_UPSTREAMS_FILE: '/tmp/mcp.json' }),
    /only one of MCP_UPSTREAMS_FILE or MCP_UPSTREAMS/,
  );
  assert.throws(() => loadMcpGatewayConfig({ MCP_UPSTREAMS: '{' }), /not valid JSON/);

  const inline = loadMcpGatewayConfig({
    MCP_UPSTREAMS: JSON.stringify({ upstreams: [docs] }),
  });
  assert.equal(inline?.config.upstreams.length, 1);

  const dir = await mkdtemp(join(tmpdir(), 'mcp-cfg-'));
  try {
    const file = join(dir, 'upstreams.json');
    await writeFile(file, JSON.stringify({ upstreams: [docs] }));
    const fromFile = loadMcpGatewayConfig({ MCP_UPSTREAMS_FILE: file });
    assert.equal(fromFile?.config.upstreams[0].name, 'docs');
    assert.throws(() => loadMcpGatewayConfig({ MCP_UPSTREAMS_FILE: join(dir, 'missing.json') }), /MCP_UPSTREAMS_FILE/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('deriveMcpPublicUrl prefers MCP_PUBLIC_URL and otherwise rewrites a trailing /v1', () => {
  assert.equal(deriveMcpPublicUrl('http://orchestrator:8080/v1', 'http://public.example/mcp/'), 'http://public.example/mcp');
  assert.equal(deriveMcpPublicUrl('http://orchestrator:8080/v1/'), 'http://orchestrator:8080/mcp');
  assert.throws(() => deriveMcpPublicUrl('http://orchestrator:8080/llm'), /does not end with \/v1/);
});
