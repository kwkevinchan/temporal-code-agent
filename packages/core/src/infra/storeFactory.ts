import { createMemoryOrchestratorStores } from '../adapters/store-memory/memoryStores';
import { createPostgresOrchestratorStores } from '../adapters/store-postgres/postgresLedgerStores';
import type { OrchestratorStores } from '../domain/ledger/ports';

export * from '../adapters/store-memory/memoryStores';
export * from '../adapters/store-postgres/postgresLedgerStores';
export * from '../adapters/store-postgres/postgresWorkspaceStore';
export * from '../domain/ledger/ports';

/**
 * Selects the orchestrator state store via `ORCHESTRATOR_STORE` (`memory` | `postgres`).
 * Defaults to `memory` for local development and unit tests.
 */
export async function createOrchestratorStoresFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<OrchestratorStores> {
  const kind = (env.ORCHESTRATOR_STORE ?? 'memory').trim().toLowerCase();
  if (kind === '' || kind === 'memory') {
    return createMemoryOrchestratorStores();
  }
  if (kind === 'postgres') {
    return createPostgresOrchestratorStores({
      databaseUrl: env.DATABASE_URL ?? '',
    });
  }
  throw new Error(`Unsupported ORCHESTRATOR_STORE "${env.ORCHESTRATOR_STORE}" (supported: memory, postgres)`);
}
