# `packages/core/src/infra`

Acts as the outermost process composition root that initializes stores, the HTTP gateway, periodic expiry sweeps, and the Temporal orchestrator worker (`storeFactory.ts`, `startOrchestrator.ts`); may depend on `domain/*`, `usecases/*`, `adapters/*`, and `@temporalio/{client,worker}`, and must not be imported by any inner layer.
