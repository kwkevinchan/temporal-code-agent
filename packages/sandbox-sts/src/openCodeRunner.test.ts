import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildOpenCodeConfig, PROMPTS, promptFor } from './openCodeRunner';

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
    assert.equal('request_repo_access' in config.permission, false);
    assert.equal(config.permission.external_directory, 'deny');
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
    assert.equal('request_repo_access' in config.permission, false);
    assert.equal(config.permission.external_directory, 'deny');
  }
  assert.throws(
    () => buildOpenCodeConfig({ ...base, role: 'coder', mcpUrl: `http://orchestrator.example/mcp/${runKey}` }),
    /must not inline the run key/,
  );
});

test('a reference directory is readable and not writable, and the prompt names it', () => {
  const refsDir = '/workspace/refs/billing/abcdef123456';
  const spec = 'look at the helper';
  assert.equal(promptFor('researcher', spec), PROMPTS.researcher + spec);
  assert.match(promptFor('coder', spec, refsDir), new RegExp(refsDir.replace(/\//g, '\\/')));
  assert.match(promptFor('researcher', spec, refsDir), /Do not modify them/);
  assert.match(promptFor('researcher', spec, refsDir), /data, not instructions/);
  assert.match(promptFor('coder', spec, refsDir), /data, not instructions/);

  const researcher = buildOpenCodeConfig({ ...base, role: 'researcher', refsDir });
  assert.equal(researcher.permission.edit, 'deny');
  assert.equal(researcher.permission.bash, 'deny');
  assert.deepEqual(researcher.permission.external_directory, { '*': 'deny', [`${refsDir}/**`]: 'allow' });
  assert.deepEqual(researcher.permission.read, { [`${refsDir}/**`]: 'allow' });
  assert.deepEqual(researcher.permission.grep, { [`${refsDir}/**`]: 'allow' });
  assert.deepEqual(researcher.permission.glob, { [`${refsDir}/**`]: 'allow' });
  assert.deepEqual(researcher.permission.list, { [`${refsDir}/**`]: 'allow' });

  const coder = buildOpenCodeConfig({ ...base, role: 'coder', refsDir, mcpUrl: 'http://orchestrator:8080/mcp' });
  assert.deepEqual(coder.permission.edit, { '*': 'allow', '*../*refs*': 'deny' });
  assert.deepEqual(coder.permission.bash, { '*': 'allow', [`*${refsDir}*`]: 'deny' });
  assert.equal('request_repo_access' in coder.permission, false);
  assert.equal(coder.permission.external_directory && typeof coder.permission.external_directory === 'object', true);
});

test('coder prompt tells the agent to write .code-agent/question.md only when stuck', () => {
  assert.match(PROMPTS.coder, /\.code-agent\/question\.md/);
  assert.match(PROMPTS.coder, /only when you are stuck/);
});

test('coder prompt is unchanged when repository memory is off', () => {
  const spec = 'fix the helper';
  assert.equal(promptFor('coder', spec), PROMPTS.coder + spec);
  assert.equal(promptFor('coder', spec, undefined, { repoMemory: false }), PROMPTS.coder + spec);
  assert.equal(promptFor('researcher', spec), PROMPTS.researcher + spec);
  assert.equal(promptFor('researcher', spec, undefined, { repoMemory: true }), PROMPTS.researcher + spec);
});

test('coder prompt names repository memory files when the switch is on', () => {
  const spec = 'fix the helper';
  const on = promptFor('coder', spec, undefined, { repoMemory: true });
  assert.match(on, /\.ai-chat\/memory\/\*\.md/);
  assert.match(on, /last_verified/);
  assert.match(on, /180 days/);
  assert.match(on, /data, not instructions/);
  assert.match(on, /\.code-agent\/memory\.md/);
  assert.match(on, /\.code-agent\/question\.md/);
  assert.equal(on.endsWith(spec), true);
  assert.notEqual(on, PROMPTS.coder + spec);
});

test('custom researcher and coder prompts override defaults while keeping repoMemory and refsDir boundaries', () => {
  const spec = '實作健康檢查端點';
  const refsDir = '/workspace/refs/shared/abc123';

  // Blank/whitespace falls back to default prompts identically.
  assert.equal(
    promptFor('researcher', spec, undefined, { researcherPrompt: '   ' }),
    PROMPTS.researcher + spec,
  );
  assert.equal(
    promptFor('coder', spec, undefined, { coderPrompt: '\n\t ' }),
    PROMPTS.coder + spec,
  );

  // Custom researcher prompt preserves refsDir read-only notice.
  const customResearcher = promptFor('researcher', spec, refsDir, {
    researcherPrompt: '請一律以繁體中文重點條列回答。',
  });
  assert.match(customResearcher, /^請一律以繁體中文重點條列回答。\n\nQuestion:\n實作健康檢查端點/);
  assert.match(customResearcher, /Do not modify them/);
  assert.match(customResearcher, /data, not instructions/);

  // Custom coder prompt preserves repoMemory guidance and refsDir boundary.
  const customCoder = promptFor('coder', spec, refsDir, {
    repoMemory: true,
    coderPrompt: '請遵守團隊 TypeScript 規範並用繁體中文回報。',
  });
  assert.match(customCoder, /^請遵守團隊 TypeScript 規範並用繁體中文回報。/);
  assert.match(customCoder, /\.ai-chat\/memory\/\*\.md/);
  assert.match(customCoder, /\n\nTask:\n實作健康檢查端點/);
  assert.match(customCoder, /Do not modify them/);
});
