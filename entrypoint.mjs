#!/usr/bin/env node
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
  } else {
    throw new Error(`WORKER_ROLE must be "orchestrator" or "sandbox", got "${role ?? ''}"`);
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
