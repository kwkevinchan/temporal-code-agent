import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildOpenCodeConfig, PROMPTS } from './openCodeRunner';

const runKey = 'rk-test-key-value';
const base = { llmBaseUrl: 'http://orchestrator:8080/v1', runKey };

test('OpenCode config omits mcp and the gateway tool rule when mcpUrl is absent', () => {
  const researcher = buildOpenCodeConfig({ ...base, role: 'researcher' });
  const coder = buildOpenCodeConfig({ ...base, role: 'coder' });
  assert.equal(researcher.mcp, undefined);
  assert.equal(coder.mcp, undefined);
  assert.equal(researcher.permission.edit, 'deny');
  assert.equal(researcher.permission.bash, 'deny');
  assert.equal(coder.permission.edit, 'allow');
  assert.equal(coder.permission.bash, 'allow');
  for (const config of [researcher, coder]) {
    assert.equal('code-agent_*' in config.permission, false);
    assert.equal(config.permission.webfetch, 'deny');
    assert.equal(config.provider.orchestrator.options.apiKey, '{env:LLM_RUN_KEY}');
    assert.equal(JSON.stringify(config).includes(runKey), false);
  }
});

test('OpenCode config adds a remote MCP block that substitutes the run key from the environment', () => {
  const mcpUrl = 'http://orchestrator:8080/mcp';
  for (const role of ['researcher', 'coder'] as const) {
    const config = buildOpenCodeConfig({ ...base, role, mcpUrl });
    assert.deepEqual(config.mcp, {
      'code-agent': {
        type: 'remote',
        url: mcpUrl,
        enabled: true,
        headers: { Authorization: 'Bearer {env:LLM_RUN_KEY}' },
      },
    });
    const json = JSON.stringify(config);
    assert.equal(json.includes(runKey), false);
    assert.equal(json.includes('{env:LLM_RUN_KEY}'), true);
    assert.equal(config.permission['code-agent_*'], 'allow');
  }
  assert.throws(
    () => buildOpenCodeConfig({ ...base, role: 'coder', mcpUrl: `http://orchestrator.example/mcp/${runKey}` }),
    /must not inline the run key/,
  );
});

test('coder prompt tells the agent to write .code-agent/question.md only when stuck', () => {
  assert.match(PROMPTS.coder, /\.code-agent\/question\.md/);
  assert.match(PROMPTS.coder, /only when you are stuck/);
});
