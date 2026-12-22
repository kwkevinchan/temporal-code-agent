# `packages/core/src/adapters/repo-access`

Handles runtime cross-repository access requests (`request_repo_access`), bundle and `baseCommit` download authorization, and grant/download audit recording (`repoAccess.ts`); may depend only on `domain/*`, `usecases/ports`, `adapters/{env-config,git-host}`, and `node:crypto`.
