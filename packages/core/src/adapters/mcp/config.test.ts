import { strict as assert } from 'node:assert';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { tokenExchangeEnabled } from '../token-exchange/tokenExchangeService';
import { deriveMcpPublicUrl, loadMcpGatewayConfig, parseMcpGatewayConfig, resolveRunUpstreams, servableUpstreams } from './config';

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
      default: ['docs'],
      unverified: [],
      byAction: { 'temporal:start-workflow': ['notes'] },
    },
  });
  assert.deepEqual(loaded.warnings, []);
  // Verified grants always carry the verifier's action, so byAction for it wins over default.
  assert.deepEqual(resolveRunUpstreams(loaded.config, true), ['notes']);
  assert.deepEqual(resolveRunUpstreams(loaded.config, true, 'other:action'), ['docs']);
  assert.deepEqual(resolveRunUpstreams(loaded.config, false), []);

  const defaults = parseMcpGatewayConfig({ upstreams: [docs] });
  assert.deepEqual(resolveRunUpstreams(defaults.config, true), ['docs']);
  assert.deepEqual(resolveRunUpstreams(defaults.config, false), []);
  assert.equal(defaults.config.limits.maxCallsPerRun, 30);
  assert.equal(defaults.config.limits.maxResponseBytes, 16 * 1024);
  assert.equal(defaults.config.limits.maxRunBytes, 256 * 1024);
  assert.equal(defaults.config.limits.timeoutMs, 10_000);

  const unlimited = parseMcpGatewayConfig({
    upstreams: [docs],
    limits: { maxCallsPerRun: 'unlimited', maxRunBytes: 'unlimited' },
  });
  assert.equal(unlimited.config.limits.maxCallsPerRun, Number.MAX_SAFE_INTEGER);
  assert.equal(unlimited.config.upstreams[0].limits.maxRunBytes, Number.MAX_SAFE_INTEGER);
  assert.throws(
    () => parseMcpGatewayConfig({ upstreams: [docs], limits: { timeoutMs: 'unlimited' } }),
    /timeoutMs must be a positive integer up to 120000$/,
  );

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
    () => parseMcpGatewayConfig({ upstreams: [docs], access: { default: ['missing'], unverified: [] } }),
    /not a configured upstream/,
  );
  assert.throws(
    () => parseMcpGatewayConfig({ upstreams: [docs], limits: { timeoutMs: 999_999 } }),
    /timeoutMs/,
  );
});

test('static tokens are required at startup; token-exchange needs the master switch', () => {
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
  // token-exchange is parsed so access rules can name it, and it is served when the switch is on.
  const exchange = { ...docs, name: 'people', auth: { type: 'token-exchange', audience: 'people-api' } };
  // Off by default: a token-exchange upstream fails startup and says what to enable.
  assert.throws(
    () => parseMcpGatewayConfig({ upstreams: [docs, exchange] }),
    /upstream "people" uses auth type token-exchange, but token exchange is disabled\. Set TOKEN_EXCHANGE_ENABLED=true/,
  );
  assert.throws(
    () => parseMcpGatewayConfig({ upstreams: [docs, exchange] }, { TOKEN_EXCHANGE_ENABLED: 'false' }),
    /token exchange is disabled/,
  );
  assert.throws(() => parseMcpGatewayConfig({ upstreams: [docs] }, { TOKEN_EXCHANGE_ENABLED: 'yes' }), /must be "true" or "false"/);
  assert.equal(tokenExchangeEnabled({}), false);
  assert.equal(tokenExchangeEnabled({ TOKEN_EXCHANGE_ENABLED: 'true' }), true);
  // On: both single-stage and two-stage token exchange are served without warnings.
  const on = { TOKEN_EXCHANGE_ENABLED: 'true' };
  const withExchange = parseMcpGatewayConfig({ upstreams: [docs, exchange] }, on);
  assert.deepEqual(withExchange.warnings, []);
  assert.deepEqual(servableUpstreams(withExchange.config, ['docs', 'people']), ['docs', 'people']);
  const staged = {
    ...exchange,
    auth: {
      type: 'token-exchange' as const,
      audience: 'people-api',
      twoStageExchange: true,
      backstageAuthUrl: 'http://backstage.example.com/api/auth/keycloak-bearer/refresh',
    },
  };
  const withStage = parseMcpGatewayConfig({ upstreams: [docs, staged] }, on);
  assert.deepEqual(withStage.warnings, []);
  assert.deepEqual(servableUpstreams(withStage.config, ['docs', 'people']), ['docs', 'people']);
  assert.throws(
    () =>
      parseMcpGatewayConfig(
        {
          upstreams: [
            {
              ...exchange,
              auth: {
                type: 'token-exchange',
                audience: 'people-api',
                backstageAuthUrl: 'http://backstage.example.com/api/auth/keycloak-bearer/refresh',
              },
            },
          ],
        },
        on,
      ),
    /backstageAuthUrl requires twoStageExchange: true/,
  );
  assert.throws(
    () => parseMcpGatewayConfig({ upstreams: [{ ...exchange, auth: { type: 'token-exchange' } }] }, on),
    /audience is required/,
  );
  // Automatic runs have no user identity, so they can never be given a token-exchange upstream.
  assert.throws(
    () =>
      parseMcpGatewayConfig({ upstreams: [docs, exchange], access: { default: 'all', unverified: ['people'] } }, on),
    /access.unverified names "people", whose auth type token-exchange needs a user identity/,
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

test('writeApproval defaults to off and rejects unknown values', () => {
  const loaded = parseMcpGatewayConfig({ upstreams: [docs] });
  assert.equal(loaded.config.upstreams[0].writeApproval, 'off');
  const perCall = parseMcpGatewayConfig({
    upstreams: [{ ...docs, writeTools: ['publish'], writeApproval: 'per-call' }],
  });
  assert.equal(perCall.config.upstreams[0].writeApproval, 'per-call');
  assert.deepEqual(perCall.config.upstreams[0].writeTools, ['publish']);
  for (const writeApproval of ['sometimes', '', true, 'on', null]) {
    assert.throws(
      () => parseMcpGatewayConfig({ upstreams: [{ ...docs, writeApproval }] }),
      /writeApproval must be "off" or "per-call"/,
      JSON.stringify(writeApproval),
    );
  }
});

test('deriveMcpPublicUrl prefers MCP_PUBLIC_URL and otherwise rewrites a trailing /v1', () => {
  assert.equal(deriveMcpPublicUrl('http://orchestrator:8080/v1', 'http://public.example/mcp/'), 'http://public.example/mcp');
  assert.equal(deriveMcpPublicUrl('http://orchestrator:8080/v1/'), 'http://orchestrator:8080/mcp');
  assert.throws(() => deriveMcpPublicUrl('http://orchestrator:8080/llm'), /does not end with \/v1/);
});

test('twoStageExchange is an optional boolean that only token-exchange upstreams may set', () => {
  const on = { TOKEN_EXCHANGE_ENABLED: 'true' };
  const two = { ...docs, name: 'catalog', auth: { type: 'token-exchange', audience: 'code-agent', twoStageExchange: true } };
  assert.deepEqual(parseMcpGatewayConfig({ upstreams: [two] }, on).config.upstreams[0].auth, two.auth);
  const off = { ...two, auth: { ...two.auth, twoStageExchange: false } };
  assert.equal((parseMcpGatewayConfig({ upstreams: [off] }, on).config.upstreams[0].auth as { twoStageExchange?: boolean }).twoStageExchange, false);
  assert.throws(
    () => parseMcpGatewayConfig({ upstreams: [{ ...two, auth: { ...two.auth, twoStageExchange: 'yes' } }] }, on),
    /twoStageExchange must be a boolean/,
  );
  for (const auth of [{ type: 'none', twoStageExchange: true }, { type: 'static', tokenEnv: 'T', twoStageExchange: true }]) {
    assert.throws(() => parseMcpGatewayConfig({ upstreams: [{ ...docs, auth }] }, { T: 'x' }), /unknown field "twoStageExchange"/);
  }
  // With the switch off the master-switch error comes first.
  assert.throws(() => parseMcpGatewayConfig({ upstreams: [two] }), /token exchange is disabled/);
});
