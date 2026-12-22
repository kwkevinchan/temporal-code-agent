import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { startOrchestrator } from './startOrchestrator';

test('startOrchestrator fails fast when LLM_BASE_URL, LLM_API_KEY, or LLM_MODEL is missing', async () => {
  await assert.rejects(
    startOrchestrator({ env: {}, workflowsPath: '/tmp/unused.js' }),
    /Missing required LLM environment variable\(s\): LLM_BASE_URL, LLM_API_KEY, LLM_MODEL/,
  );

  await assert.rejects(
    startOrchestrator({
      env: { LLM_BASE_URL: 'https://llm.example.com/v1', LLM_API_KEY: 'sk-test-fake' },
      workflowsPath: '/tmp/unused.js',
    }),
    /Missing required LLM environment variable\(s\): LLM_MODEL/,
  );

  await assert.rejects(
    startOrchestrator({
      env: { LLM_BASE_URL: 'https://llm.example.com/v1', LLM_MODEL: 'example/model' },
      workflowsPath: '/tmp/unused.js',
    }),
    /Missing required LLM environment variable\(s\): LLM_API_KEY/,
  );

  await assert.rejects(
    startOrchestrator({
      env: { LLM_API_KEY: 'sk-test-fake', LLM_MODEL: 'example/model' },
      workflowsPath: '/tmp/unused.js',
    }),
    /Missing required LLM environment variable\(s\): LLM_BASE_URL/,
  );
});
