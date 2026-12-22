# `packages/core/src/adapters/store-memory`

Implements `domain/ledger` store ports in process memory and local patch files by delegating all business rules to `domain/workspace/rules` and `domain/ledger/rules` (`memoryStores.ts`, `filePatchStore.ts`), and holds the workspace operation flow that both store backends share (`baseWorkspaceStore.ts`); may depend only on `domain/*`, `adapters/env-config`, and `node:{crypto,fs,path}`.
