import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ApplicationFailure } from '@temporalio/activity';
import { buildOpenCodeConfig, OpenCodeRunner, PROMPTS, promptFor } from './openCodeRunner';
import { ensureOpenCodeDbInitialized } from './opencodeSession';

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
  assert.equal(typeof coder.permission.bash, 'object');
  const bashRules = coder.permission.bash as Record<string, string>;
  assert.equal(bashRules['*'], 'deny');
  assert.equal(bashRules['git status*'], 'allow');
  assert.equal(bashRules['npm *'], 'allow');
  assert.equal(bashRules['node *'], 'allow');
  assert.equal(bashRules['*../*'], 'deny');
  assert.equal(bashRules['*/workspace/*'], 'deny');
  assert.equal(bashRules['curl *'], 'deny');
  assert.equal(bashRules['* curl *'], 'deny');
  assert.equal(bashRules['nc *'], 'deny');
  assert.equal(bashRules['*nc *'], undefined);
  assert.equal(bashRules['printenv*'], 'deny');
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

test('OpenCode config names the provider google and sets the reasoning effort only when configured', () => {
  const previous = process.env.AGENT_REASONING_EFFORT;
  try {
    delete process.env.AGENT_REASONING_EFFORT;
    for (const reasoningEffort of [undefined, '', '  ']) {
      const config = buildOpenCodeConfig({ ...base, role: 'coder' }, { reasoningEffort });
      assert.equal(config.model, 'orchestrator/model');
      assert.equal(config.provider.orchestrator.options.name, 'google');
      assert.deepEqual(config.provider.orchestrator.models, { model: { name: 'model' } });
    }
    process.env.AGENT_REASONING_EFFORT = ' low ';
    const config = buildOpenCodeConfig({ ...base, role: 'coder' });
    assert.equal(config.model, 'openaiCompatible/model');
    assert.deepEqual(Object.keys(config.provider), ['openaiCompatible']);
    assert.equal(config.provider.openaiCompatible.options.name, 'google');
    assert.deepEqual(config.provider.openaiCompatible.models, {
      model: { name: 'model', options: { reasoningEffort: 'low' } },
    });
  } finally {
    if (previous === undefined) delete process.env.AGENT_REASONING_EFFORT;
    else process.env.AGENT_REASONING_EFFORT = previous;
  }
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
  const coderBash = coder.permission.bash as Record<string, string>;
  assert.equal(coderBash['*'], 'deny');
  assert.equal(coderBash[`*${refsDir}*`], 'deny');
  assert.equal(coderBash['*../*'], 'deny');
  assert.equal(coderBash['npm *'], 'allow');
  assert.equal('request_repo_access' in coder.permission, false);
  assert.equal(coder.permission.external_directory && typeof coder.permission.external_directory === 'object', true);
});

test('coder prompt tells the agent to write .code-agent/question.md only when stuck', () => {
  assert.match(PROMPTS.coder, /\.code-agent\/question\.md/);
  assert.match(PROMPTS.coder, /only when you are stuck/);
  assert.match(PROMPTS.coder, /targeted grep\/glob/);
  assert.match(PROMPTS.coder, /stop exploring immediately/);
});

test('coder prompt forbids Git remote work in the sandbox', () => {
  assert.match(PROMPTS.coder, /no Git remote credentials/);
  assert.match(PROMPTS.coder, /never run `git commit`, `git push`, `gh`, `glab` or `curl`/);
});

test('researcher prompt guides targeted search and early stop', () => {
  assert.match(PROMPTS.researcher, /targeted grep\/glob/);
  assert.match(PROMPTS.researcher, /stop exploring once you have verified/);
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

// Captured from `opencode run --format json` (opencode-ai@1.19.6).
const FIXTURE_403 =
  '{"type":"error","timestamp":1797588977588,"sessionID":"ses_d7758ff20ffedp8Q51pQpH66Pd","error":{"name":"APIError","data":{"message":"token limit of 1000 reached for this run","statusCode":403,"isRetryable":false,"responseHeaders":{"content-type":"application/json"},"responseBody":"{\\"error\\":{\\"code\\":\\"token_limit_reached\\",\\"message\\":\\"token limit of 1000 reached for this run\\"}}","metadata":{"url":"http://127.0.0.1:44327/v1/chat/completions"}}}}';

const FIXTURE_401 =
  '{"type":"error","timestamp":1797588981210,"sessionID":"ses_d7758f11bffefSjswYK8dKrlnQ","error":{"name":"APIError","data":{"message":"unknown key","statusCode":401,"isRetryable":false,"responseHeaders":{"content-type":"application/json"},"responseBody":"{\\"error\\":{\\"message\\":\\"unknown key\\"}}","metadata":{"url":"http://127.0.0.1:44327/v1/chat/completions"}}}}';

const runInput = {
  role: 'researcher' as const,
  spec: 'Say hi',
  workdir: '/tmp/work',
  llmBaseUrl: 'http://orchestrator:8080/v1',
  runKey,
  maxSeconds: 60,
};

test('OpenCodeRunner surfaces stdout error events and omits raw stdout tail when error events are parsed', async () => {
  const runner = new OpenCodeRunner(async () => ({
    code: 1,
    signal: null,
    stdout: `${FIXTURE_401}\n`,
    stderr: `minor warning leaking ${runKey}\n`,
    timedOut: false,
    aborted: false,
  }));

  await assert.rejects(
    () => runner.run(runInput),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err instanceof ApplicationFailure, false);
      assert.match(err.message, /^opencode exited 1:/);
      assert.match(err.message, /APIError \(401\): unknown key/);
      assert.match(err.message, /stderr: minor warning leaking \[REDACTED\]/);
      assert.doesNotMatch(err.message, /stdout:/);
      assert.doesNotMatch(err.message, /responseHeaders/);
      assert.doesNotMatch(err.message, /127\.0\.0\.1/);
      assert.equal(err.message.includes(runKey), false);
      return true;
    },
  );
});

test('OpenCodeRunner throws non-retryable TokenLimitReached on 403 token_limit_reached', async () => {
  for (const exitCode of [1, 0]) {
    const runner = new OpenCodeRunner(async () => ({
      code: exitCode,
      signal: null,
      stdout: `${FIXTURE_403}\n`,
      stderr: '',
      timedOut: false,
      aborted: false,
    }));

    await assert.rejects(
      () => runner.run(runInput),
      (err: unknown) => {
        assert.ok(err instanceof ApplicationFailure);
        assert.equal(err.type, 'TokenLimitReached');
        assert.equal(err.nonRetryable, true);
        assert.match(err.message, /token limit of 1000 reached for this run/);
        return true;
      },
    );
  }
});

test('OpenCodeRunner appends error events when exiting 0 without an answer and clamps very long output', async () => {
  const runner = new OpenCodeRunner(async () => ({
    code: 0,
    signal: null,
    stdout: `${FIXTURE_401}\n`,
    stderr: '',
    timedOut: false,
    aborted: false,
  }));

  await assert.rejects(() => runner.run(runInput), /The agent finished without an answer: APIError \(401\): unknown key/);

  const noisyRunner = new OpenCodeRunner(async () => ({
    code: 2,
    signal: null,
    stdout: 'a'.repeat(5000),
    stderr: 'b'.repeat(5000),
    timedOut: false,
    aborted: false,
  }));

  await assert.rejects(
    () => noisyRunner.run(runInput),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.length <= 1600);
      assert.match(err.message, /stderr:/);
      assert.match(err.message, /stdout:/);
      return true;
    },
  );
});

test('OpenCodeRunner redacts runKey before truncating when it straddles the 500-char tail boundary', async () => {
  const longKey = 'rk-boundary-secret-0123456789abcdef';
  const trailingHalf = longKey.slice(-16);
  const leadingHalf = longKey.slice(0, 16);
  // Place longKey so the 500-char tail cut slices right through its middle.
  const tailPadding = 'x'.repeat(500 - 16);
  const runner = new OpenCodeRunner(async () => ({
    code: 1,
    signal: null,
    stdout: `prefix-${longKey}${tailPadding}`,
    stderr: `prefix-${longKey}${tailPadding}`,
    timedOut: false,
    aborted: false,
  }));

  await assert.rejects(
    () => runner.run({ ...runInput, runKey: longKey }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(longKey), false);
      assert.equal(err.message.includes(trailingHalf), false);
      assert.equal(err.message.includes(leadingHalf), false);
      return true;
    },
  );

  // Also check exit 0 with an oversized error message where longKey straddles truncation.
  const bigMsg = `${'m'.repeat(700)}${longKey}${'n'.repeat(1200)}`;
  const exitZeroRunner = new OpenCodeRunner(async () => ({
    code: 0,
    signal: null,
    stdout: `${JSON.stringify({ type: 'error', error: { name: 'APIError', data: { message: bigMsg, statusCode: 500 } } })}\n`,
    stderr: '',
    timedOut: false,
    aborted: false,
  }));

  await assert.rejects(
    () => exitZeroRunner.run({ ...runInput, runKey: longKey }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(longKey), false);
      assert.equal(err.message.includes(trailingHalf), false);
      assert.equal(err.message.includes(leadingHalf), false);
      return true;
    },
  );
});

test('ensureOpenCodeDbInitialized runs once across concurrent callers and retries after failure', async () => {
  const dataHome = await mkdtemp(join(tmpdir(), 'opencode-db-init-'));
  try {
    let calls = 0;
    const execProc = async (opts: { command: string; args: string[] }) => {
      calls += 1;
      assert.equal(opts.command, 'opencode');
      assert.deepEqual(opts.args, ['session', 'list']);
      await new Promise(resolve => setTimeout(resolve, 25));
      return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
    };
    const env = { HOME: dataHome, XDG_DATA_HOME: dataHome };
    await Promise.all(
      Array.from({ length: 5 }, () => ensureOpenCodeDbInitialized({ env, execProc })),
    );
    assert.equal(calls, 1);

    // Subsequent call after completion reuses cached initialization without spawning again.
    await ensureOpenCodeDbInitialized({ env, execProc });
    assert.equal(calls, 1);
  } finally {
    await rm(dataHome, { recursive: true, force: true });
  }

  // Failed initialization clears cache so the next attempt can succeed.
  const retryHome = await mkdtemp(join(tmpdir(), 'opencode-db-retry-'));
  try {
    let attempts = 0;
    const env = { HOME: retryHome, XDG_DATA_HOME: retryHome };
    const execProc = async () => {
      attempts += 1;
      if (attempts === 1) {
        return { code: 1, signal: null, stdout: '', stderr: 'temporary failure', timedOut: false, aborted: false };
      }
      return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
    };
    await assert.rejects(() => ensureOpenCodeDbInitialized({ env, execProc }), /opencode db init failed \(1\)/);
    await ensureOpenCodeDbInitialized({ env, execProc });
    assert.equal(attempts, 2);
  } finally {
    await rm(retryHome, { recursive: true, force: true });
  }
});

test('OpenCodeRunner awaits ensureDbReady before spawning opencode run', async () => {
  const events: string[] = [];
  const runner = new OpenCodeRunner(
    async () => {
      events.push('exec');
      return {
        code: 0,
        signal: null,
        stdout: `${JSON.stringify({ type: 'text', sessionID: 'ses_1', part: { text: 'ok' } })}\n`,
        stderr: '',
        timedOut: false,
        aborted: false,
      };
    },
    async () => {
      events.push('init');
    },
  );
  await runner.run({
    workdir: '/tmp',
    role: 'researcher',
    spec: 'check',
    llmBaseUrl: 'http://orchestrator:8080/v1',
    runKey: 'rk-init-order',
    maxSeconds: 30,
  });
  assert.deepEqual(events, ['init', 'exec']);
});
