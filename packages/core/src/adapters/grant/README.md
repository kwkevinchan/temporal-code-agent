# `packages/core/src/adapters/grant`

Implements environment-configured grant verifier wiring and internal child-workflow `internal-child-v1.` HMAC grant minting and verification (`grantEnv.ts`, `internalChildGrant.ts`); may depend only on `domain/*`, `usecases/ports`, `adapters/store-memory`, `node:crypto`, and `@temporalio/activity`.
