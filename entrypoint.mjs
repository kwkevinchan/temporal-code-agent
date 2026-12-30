#!/usr/bin/env node
import { rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

async function main() {
  const role = process.env.WORKER_ROLE;
  if (role === 'orchestrator') {
    const { startOrchestrator } = require('@temporal-code-agent/core/main');
    const workflowsPath =
      process.env.WORKFLOWS_PATH ?? require.resolve('@temporal-code-agent/sandbox-sts/workflows');

    await startOrchestrator({
      env: process.env,
      workflowsPath,
      loadGrantVerifier: async (env, { now }) => {
        let BackstageGrantVerifier;
        try {
          ({ BackstageGrantVerifier } = require('@temporal-code-agent/grant-backstage'));
        } catch (error) {
          if (error?.code === 'MODULE_NOT_FOUND' || error?.code === 'ERR_MODULE_NOT_FOUND') {
            throw new Error(
              'ASYNC_TASK_GRANT_SECRET is set, but "@temporal-code-agent/grant-backstage" is not installed.',
            );
          }
          throw error;
        }
        return new BackstageGrantVerifier({
          secret: env.ASYNC_TASK_GRANT_SECRET,
          audience: env.ASYNC_TASK_GRANT_AUDIENCE,
          now,
        });
      },
      loadTokenExchangeAdapter: async env => {
        let createKeycloakTokenExchangeFromEnv;
        try {
          ({ createKeycloakTokenExchangeFromEnv } = require('@temporal-code-agent/auth-keycloak'));
        } catch (error) {
          if (error?.code === 'MODULE_NOT_FOUND' || error?.code === 'ERR_MODULE_NOT_FOUND') {
            throw new Error(
              'TOKEN_EXCHANGE_ENABLED=true, but "@temporal-code-agent/auth-keycloak" is not installed.',
            );
          }
          throw error;
        }
        return createKeycloakTokenExchangeFromEnv(env);
      },
    });
  } else if (role === 'sandbox') {
    const { startSandboxWorker } = require('@temporal-code-agent/sandbox-sts/main');
    await startSandboxWorker({ env: process.env });
  } else if (role === 'sandbox-token') {
    // Runs before a sandbox. Only this step holds the secret; the sandbox gets the token of its shard.
    const { parseSandboxShard } = require('@temporal-code-agent/core/config');
    const { sandboxToken } = require('@temporal-code-agent/core/sandboxAuth');
    const file = process.env.SANDBOX_AUTH_TOKEN_FILE;
    if (!file) throw new Error('SANDBOX_AUTH_TOKEN_FILE is required');
    const token = sandboxToken(process.env.SANDBOX_AUTH_SECRET, parseSandboxShard(process.env.SANDBOX_SHARD));
    await rm(file, { force: true });
    await writeFile(file, token, { mode: 0o400 });
  } else {
    throw new Error(`WORKER_ROLE must be "orchestrator", "sandbox" or "sandbox-token", got "${role ?? ''}"`);
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
