# `packages/core/src/adapters/store-memory`

Implements `domain/ledger` store ports in process memory and local patch files by delegating all business rules to `domain/workspace/rules` and `domain/ledger/rules` (`memoryStores.ts`, `filePatchStore.ts`); may depend only on `domain/*`, `adapters/env-config`, and `node:{crypto,fs,path}`.
