# `packages/core/src/adapters/backstage-delivery`

Exchanges a fresh Backstage user token, verifies owner identity, and delivers finalized delegation results to the Backstage Actions API (`deliverResult.ts`); may depend only on `domain/*`, `usecases/ports`, `adapters/{token-exchange,env-config}`, and `@temporalio/activity`.
