# `packages/core/src/adapters/env-config`

Parses and validates `process.env` into typed configuration objects and wires default environment bindings for the `./config` and `./workspace` public entrypoints (`configEntry.ts`, `workspaceEntry.ts`, `repoAllowlistEnv.ts`, `delegationEnv.ts`, `parse.ts`); may depend only on `domain/*` and `usecases/workspace`.
