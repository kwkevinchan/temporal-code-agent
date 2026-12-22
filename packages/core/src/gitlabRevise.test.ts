import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const REVISE_SCRIPT_PATH = resolve(__dirname, '../../../.gitlab/code-agent/revise.mjs');

const importEsm = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<unknown>;

test('gitlab revise.mjs isRepoPath supports multi-level subgroups and rejects invalid paths', async () => {
  const mod = (await importEsm(pathToFileURL(REVISE_SCRIPT_PATH).href)) as {
    isRepoPath: (repo: string) => boolean;
  };
  assert.equal(typeof mod.isRepoPath, 'function');

  for (const valid of ['group/project', 'group/sub/project', 'a/b/c/d']) {
    assert.equal(mod.isRepoPath(valid), true, `expected valid: ${valid}`);
  }

  for (const invalid of ['single', '/a/b', 'a/b/', 'a//b', 'a/../b', 'a/./b']) {
    assert.equal(mod.isRepoPath(invalid), false, `expected invalid: ${invalid}`);
  }
});

test('gitlab revise.mjs does not skip multi-level group paths as unsupported nested groups', () => {
  const child = spawnSync(process.execPath, [REVISE_SCRIPT_PATH], {
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      ...process.env,
      CI_PIPELINE_SOURCE: 'merge_request_event',
      CI_MERGE_REQUEST_LABELS: 'code-agent-fix',
      CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: 'code-agent/task-1',
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME: 'main',
      CI_MERGE_REQUEST_IID: '42',
      CI_PROJECT_ID: '1234',
      CI_PROJECT_PATH: 'org/team/subteam/service',
      CI_PROJECT_URL: 'https://gitlab.example.com/org/team/subteam/service',
      CI_API_V4_URL: 'http://127.0.0.1:1/api/v4',
      CI_PIPELINE_ID: '999',
      CI_COMMIT_AUTHOR: 'Alice <alice@example.com>',
      CODE_AGENT_GITLAB_TOKEN: 'dummy-token',
      TEMPORAL_ADDRESS: '127.0.0.1:7233',
    },
  });

  const combined = `${child.stdout ?? ''}\n${child.stderr ?? ''}`;
  assert.equal(
    /nested groups are not supported/i.test(combined),
    false,
    `unexpected nested-group skip output: ${combined}`,
  );
  assert.equal(
    /skip: invalid project path/i.test(combined),
    false,
    `unexpected invalid-project-path skip output: ${combined}`,
  );
  // With unreachable CI_API_V4_URL, the script must have moved past path validation into curl/API access.
  assert.notEqual(child.status, 0, `expected non-zero exit when API is unreachable, got output: ${combined}`);
});
