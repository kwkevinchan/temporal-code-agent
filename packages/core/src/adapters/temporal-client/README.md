# `packages/core/src/adapters/temporal-client`

Discovers live sandbox task queues via `@temporalio/client` (with DNS fallback) and signals/queries per-user quota workflows (`discovery.ts`, `quotaClient.ts`); may depend only on `domain/*`, `usecases/ports`, `adapters/temporal-workflow/messages`, `@temporalio/client`, and `node:dns`.
