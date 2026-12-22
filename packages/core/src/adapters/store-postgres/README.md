# `packages/core/src/adapters/store-postgres`

Implements `domain/ledger` store ports on PostgreSQL (9-table DDL, advisory locks, and `SELECT ... FOR UPDATE` row locks) by invoking the shared `domain` pure rule functions (`schema.ts`, `postgresWorkspaceStore.ts`, `postgresLedgerStores.ts`, `transaction.ts`); may depend only on `domain/*`, `adapters/store-memory/{filePatchStore,baseWorkspaceStore}`, `pg`, and `node:crypto`.
