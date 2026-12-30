# `packages/core/src/adapters/env-config`

Parses and validates `process.env` into typed configuration objects and wires default environment bindings for the `./config`, `./workspace`, and `./sandboxAuth` public entrypoints (`configEntry.ts`, `workspaceEntry.ts`, `repoAllowlistEnv.ts`, `delegationEnv.ts`, `sandboxAuth.ts`, `parse.ts`); may depend only on `domain/*`, `usecases/workspace`, and `node:crypto`.
