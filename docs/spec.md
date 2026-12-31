# Behavioral and Contract Specification

This document specifies the behavioral invariants and external contracts of `temporal-code-agent`, organized by design intent into eight domain categories (`Capability → Behavior → Frozen Contract → Guardrail Test`). Every frozen contract names the automated guardrail test(s) that enforce it.

---

## 1. Run Contracts, Configuration, and Identity Authorization

### Design Intent
Validate every workflow input and runtime configuration deterministically before any external call or sandbox execution starts, and enforce replay-protected signed grants and pluggable identity provider adapters at the orchestrator boundary.

### Capabilities, Behaviors, and Contracts

1. **Workflow Input and JSON Schema Contracts**
   - **Behavior**:
     - `readInput` accepts a single structured object input (rejecting non-objects and legacy JSON-encoded strings).
     - `role` must be `'researcher'` or `'coder'`; `workspaceKey` is optional, must match `^[a-z0-9][a-z0-9-]{0,62}$` when given, and is otherwise derived from the workflow ID; `spec` is truncated via `truncateHeadTail` to `MAX_SPEC_CHARS` (`32000` Unicode code points).
     - `repo` and `baseBranch` are required unless `workspace.scratch === true` (in which case omitted `repo`/`baseBranch` normalize to `''`).
     - `targetBranch`, when provided, must match `^code-agent/` and `BRANCH_RE` (without `..`), and `baseBranch` must not itself be a `code-agent/*` branch (`readInput` currently validates `isAgentBranch` + `BRANCH_RE` and accepts `code-agent/memory`, while `pushPatch` and `proposeRepoMemory` separately guard `^code-agent/memory(?:$|[-/])`).
     - `maxVerifyAttempts` and `maxRevisions` accept integers in `1..10` (default `3`); `humanAnswerTimeoutHours` must be `> 0` and `< 24` (default `12`); `approvers` accepts `1..20` entries matching `^(group|user):.+$`.
     - `validateJsonSchema` validates workflow inputs and outputs against draft-07 JSON Schema subsets without external I/O (safe inside Temporal's workflow V8 isolate).
   - **Frozen Contracts**:
     - [contracts/code-agent.contract.json](../contracts/code-agent.contract.json) (`version: "1.0.0"`, operation `"execute"`).
     - [contracts/delegation.contract.json](../contracts/delegation.contract.json) (`version: "1.0.0"`, operation `"execute"`).
     - Public entrypoint `@temporal-code-agent/core/contractValidator` (`validateJsonSchema`, `resolveContractOperation`).
   - **Guardrail Tests**:
     - [packages/core/test/workflows-and-json-contracts.contract.test.mjs](../packages/core/test/workflows-and-json-contracts.contract.test.mjs) (`code-agent.contract.json v1.0.0 validates execute inputs and outputs`, `delegation.contract.json v1.0.0 validates execute inputs and outputs`, `readInput enforces required fields, scratch exemptions, branch rules, and numeric bounds`).
     - `packages/core/src/domain/contracts/input.test.ts`.

2. **Environment Configuration, Queue Routing, and Text Truncation**
   - **Behavior**:
     - Task queue names are deterministic: orchestrator polls `ORCHESTRATOR_QUEUE = 'code-agent'`; the orchestrator polls `${SANDBOX_QUEUE_PREFIX}${shard}` (`'agent-sandbox-<shard>'`, default shard `0`) for the sandbox of that shard.
     - `sandboxQueue(workspaceKey, liveQueues)` routes deterministically via FNV-1a + MurmurHash3 `fmix32` rendezvous hashing.
     - `truncateHeadTail` preserves head and tail Unicode code points without splitting UTF-16 surrogate pairs.
     - All 74 project environment variables (+ `<MCP_STATIC_TOKEN_ENV>`) and their defaults are documented in [docs/configuration.md](./configuration.md).
   - **Frozen Contracts**:
     - Task queues `'code-agent'` and `'agent-sandbox-<N>'`.
     - All 74 environment variable names and parser defaults (`MAX_PATCH_BYTES = 20971520`, `LLM_PUBLIC_URL = 'http://orchestrator:8080/v1'`, `UPSERT_SEARCH_ATTRIBUTES = true`, `REPO_MEMORY_ENABLED = false`, `SANDBOX_SHARD = 0`).
     - Public entrypoints `@temporal-code-agent/core/config` and `@temporal-code-agent/core/truncate`.
   - **Guardrail Tests**:
     - [scripts/check-docs.mjs](../scripts/check-docs.mjs) (bidirectional 74-variable check against [docs/configuration.md](./configuration.md)).
     - [packages/core/test/env-and-snapshot.contract.test.mjs](../packages/core/test/env-and-snapshot.contract.test.mjs) (`environment variable parser defaults match hardcoded literal contract` and `startOrchestrator applies runtime default env vars including LLM_PUBLIC_URL and MCP_PUBLIC_URL`).
     - [packages/core/test/workflows-and-json-contracts.contract.test.mjs](../packages/core/test/workflows-and-json-contracts.contract.test.mjs) (`frozen queue names, quota id normalization, replay patches, and workflow message definitions`).
     - `packages/core/src/adapters/env-config/configEntry.test.ts` and `packages/core/src/domain/shared/truncate.test.ts`.

3. **Signed Grant Verification and Keycloak Token Exchange Adapter**
   - **Behavior**:
     - `verifyGrant` routes `internal-child-v1.` grants to internal HMAC-SHA256 verification and external grants to `GrantVerifier` (`BackstageGrantVerifier` when `ASYNC_TASK_GRANT_SECRET` is configured, or `ALLOW_UNVERIFIED_RUNS` fallback), enforcing audience (`code-agent-worker` by default), action (`temporal:start-workflow` by default), expiry, and single-use `jti` replay protection (allowing idempotent retries by the same non-empty `runKey`).
     - When `UPSERT_SEARCH_ATTRIBUTES=false`, `verifyGrant` attaches `upsertSearchAttributes: false` to its return value (omitted when `true` so existing workflow histories match).
     - `KeycloakTokenExchangeAdapter` handles OAuth 2.0 `refresh_token`, RFC 8693 `token-exchange`, Backstage `keycloak-bearer` `/api/auth/keycloak-bearer/refresh` secondary exchange, and token revocation (supporting optional `TOKEN_EXCHANGE_REVOKE_URL` override, deriving `<prefix>/revoke` when `TOKEN_EXCHANGE_BASE_URL` is used or `TOKEN_EXCHANGE_TOKEN_URL` ends with `/token`, emitting a non-blocking startup `console.warn` when neither can be resolved, and logging a `console.warn` on skipped or failed revocations without blocking delegation teardown). `revokeToken` calls the IdP when the unverified JWT payload has `typ: "Offline"`; any other value is skipped with a `console.warn` that names only the `typ`. A missing `typ`, or a token that is not a 3-part JWT, is also skipped that way unless `TOKEN_EXCHANGE_REVOKE_OPAQUE=true`.
   - **Frozen Contracts**:
     - Activity `verifyGrant`.
     - Public entrypoints `@temporal-code-agent/core/grant`, `@temporal-code-agent/grant-backstage`, and `@temporal-code-agent/auth-keycloak`.
   - **Guardrail Tests**:
     - [packages/core/test/activities.contract.test.mjs](../packages/core/test/activities.contract.test.mjs) (`verifyGrant attaches upsertSearchAttributes: false when UPSERT_SEARCH_ATTRIBUTES=false`).
     - [packages/core/test/exports.contract.test.mjs](../packages/core/test/exports.contract.test.mjs).
     - `packages/core/src/adapters/grant/grantEnv.test.ts`, `packages/grant-backstage/src/grantVerifier.test.ts`, `packages/auth-keycloak/src/keycloakAdapter.test.ts`.

---

## 2. State Persistence, Workspace Leases, and Run Ledger

### Design Intent
Consolidate all shared orchestrator state (short-lived run keys, patch/snapshot blobs, used JTIs, run token/waiting state, MCP call reservations and 30-day audit logs, repository grants/downloads, and workspace lease state machines) behind an identical contract across `memory` and `postgres` backends.

### Capabilities, Behaviors, and Contracts

1. **Run Ledger, Run Keys, JTI Replay Store, and MCP Call Log**
   - **Behavior**:
     - `RunKeyStore` issues `rk-<24B base64url>` keys with TTL and token ceiling, accumulates token usage, and revokes keys.
     - `JtiStore.consume` rejects unexpired JTI reuse by a different `runKey` while allowing idempotent retries by the same `runKey` and overwriting expired entries.
     - `RunStore` registers runs once (`insert-once`), extends expiry monotonically while cascading expiry extensions to `orchestrator_repo_grants` and `orchestrator_bundle_downloads`, accumulates usage idempotently per `accumulatedKey`, tracks `waiting` metadata, and serializes per-run mutations via `lockRun` (including legacy read fallback to `orchestrator_mcp_runs`).
     - `McpCallLogStore` atomically reserves quota against `maxCallsPerRun` and `maxRunBytes` (recording `over_limit` with `0` bytes on rejection, or `pending` finalized to `success`/`denied`/`blocked`/`timeout`/`error`), retaining call logs for 30 days.
   - **Guardrail Tests**:
     - `packages/core/src/adapters/store-postgres/store.test.ts` (runs against both `memory` and PostgreSQL 16 in CI).

2. **Workspace Lease State Machine and Patch/Snapshot Blob Storage**
   - **Behavior**:
     - `WorkspaceStore` enforces strict owner isolation (any cross-owner operation throws `WorkspaceError('workspace_not_found')`), computes `idleExpiresAt = min(now + idleTtlMs, hardExpiresAt)`, caps lease expiry at `hardExpiresAt`, lazily transitions expired active workspaces to `expired` tombstones, rejects concurrent lease claims by different holders with `workspace_busy` (while renewing idempotently for the same holder), validates `leaseId`/`expectedWorktreePath`/`expectedSandboxQueue` in `verifyLease`, never brings a lease expiry forward when `heartbeatLease` gets `keepLonger` (sandbox HTTP renewals, and a child on a delegated lease), rejects `destroy` without `force: true` on active leases with `workspace_busy`, and sweeps expired tombstones returning orphaned snapshot IDs.
     - `PatchStore` / `PostgresPatchStore` stores binary diffs and gzipped snapshots as `patch-<32-hex>` blobs and verifies byte size and SHA-256 via `timingSafeEqual` on `readVerified`.
   - **Guardrail Tests**:
     - `packages/core/src/adapters/store-postgres/store.test.ts`, `packages/core/src/adapters/store-memory/filePatchStore.test.ts`, `packages/core/src/usecases/workspace/workspaceService.test.ts`.

3. **PostgreSQL 9-Table Schema Contract**
   - **Frozen Contract**:
     - Schema initialization acquires `pg_advisory_lock(724910823)` and ensures exact tables, columns, primary keys, and indexes for:
       1. `orchestrator_run_keys` (`run_id` PK, `key` UNIQUE, `expires_at`, `max_tokens`, `used`, `revoked`; index `idx_orchestrator_run_keys_expires_at`)
       2. `orchestrator_patches` (`id` PK, `data`, `bytes`, `sha256`, `expires_at`; index `idx_orchestrator_patches_expires_at`)
       3. `orchestrator_used_jtis` (`jti` PK, `run_key`, `expires_at`; index `idx_orchestrator_used_jtis_expires_at`)
       4. `orchestrator_mcp_runs` (`run_id` PK, `initiator`, `verified`, `upstreams`, `expires_at`; index `idx_orchestrator_mcp_runs_expires_at`)
       5. `orchestrator_mcp_calls` (`id` BIGSERIAL PK, `run_id`, `initiator`, `upstream`, `tool`, `params`, `result_count`, `bytes`, `duration_ms`, `outcome`, `created_at`; indexes `idx_orchestrator_mcp_calls_run_id`, `idx_orchestrator_mcp_calls_created_at`)
       6. `orchestrator_runs` (`run_id` PK, `trigger`, `initiator`, `verified`, `upstreams`, `max_tokens`, `used_tokens`, `accumulated_key`, `waiting`, `wait_reason`, `expires_at`, `extra`; index `idx_orchestrator_runs_expires_at`)
       7. `orchestrator_repo_grants` (`id` BIGSERIAL PK, `run_id`, `repo`, `branch`, `requester`, `initiator`, `approver`, `decision`, `reason`, `created_at`, `expires_at`; indexes `idx_orchestrator_repo_grants_run_id`, `idx_orchestrator_repo_grants_expires_at`)
       8. `orchestrator_bundle_downloads` (`id` BIGSERIAL PK, `run_id`, `repo`, `branch`, `created_at`, `expires_at`; indexes `idx_orchestrator_bundle_downloads_run_id`, `idx_orchestrator_bundle_downloads_expires_at`)
       9. `orchestrator_workspaces` (`id` PK, `owner`, `status`, `repo`, `base_branch`, `created_at`, `updated_at`, `last_activity_at`, `idle_expires_at`, `hard_expires_at`, `tombstone_until`, `lease`, `latest_snapshot`; indexes `idx_orchestrator_workspaces_owner`, `idx_orchestrator_workspaces_status_expiry`, `idx_orchestrator_workspaces_tombstone`)
   - **Guardrail Tests**:
     - [packages/core/test/postgres-schema.contract.test.mjs](../packages/core/test/postgres-schema.contract.test.mjs) (`postgres schema exposes exact 9 orchestrator_* tables, column types, and indexes`, enforced in CI `postgres-store-test`).

---

## 3. First-Class Workspaces, Snapshots, and Sandbox Execution

### Design Intent
Keep sandbox pods stateless, read-only hardened, and replaceable while persisting uncommitted work and OpenCode session context as lease-protected gzipped snapshots supporting both Git-backed and repo-less `scratch` workspaces with automatic shard discovery and failover.

### Capabilities, Behaviors, and Contracts

1. **Orchestrator Workspace Service and Sandbox Shard Discovery**
   - **Behavior**:
     - `WorkspaceService` coordinates `WorkspaceStore` and `PatchStoreBackend`, deleting superseded or swept snapshot blobs and re-checking repository readability when resuming repo-bound workspaces.
     - `discoverLiveSandboxes` queries Temporal `DescribeTaskQueue` for active `agent-sandbox-<N>` pollers and falls back to DNS (`SANDBOX_DNS_HOST`) when Temporal reports none.
   - **Frozen Contracts**:
     - `WorkspaceErrorCode` values: `workspace_not_found`, `workspace_busy`, `workspace_expired`, `workspace_destroyed`, `workspace_lease_lost`, `workspace_lost`, `workspace_base_commit_missing`, `snapshot_too_large`, `workspace_repo_denied`, `workspace_source_mismatch`.
     - Orchestrator Activities (10): `discoverSandboxes`, `createWorkspace`, `claimWorkspaceLease`, `verifyWorkspaceLease`, `heartbeatWorkspaceLease`, `commitWorkspaceSnapshot`, `releaseWorkspaceLease`, `destroyWorkspace`, `inspectWorkspace`, `listWorkspaces`.
     - Public entrypoints `@temporal-code-agent/core/workspaceTypes`, `@temporal-code-agent/core/workspace`, `@temporal-code-agent/core/provider`, and `@temporal-code-agent/core/agentRunner`.
   - **Guardrail Tests**:
     - [packages/core/test/activities.contract.test.mjs](../packages/core/test/activities.contract.test.mjs) (`orchestratorActivities exposes exactly 36 public activities without _verifyInternalChildGrant`, `callee contract: all 36 orchestrator activities match wire input and output shapes`, `workspace errors map to non-retryable ApplicationFailure with WorkspaceErrorCode`).
     - [packages/core/test/exports.contract.test.mjs](../packages/core/test/exports.contract.test.mjs).
     - `packages/core/src/usecases/workspace/workspaceService.test.ts`, `packages/core/src/adapters/temporal-client/discovery.test.ts`.

2. **Sandbox Activities, STS Soft Guard, Verification, and Snapshot Envelope**
   - **Behavior**:
     - Sandbox serializes per-`workspaceKey` access with `flock`, enforces read-only `chmod` on reference checkouts, emits dual heartbeats (Temporal activity heartbeat + HTTP `POST /workspaces/:id/heartbeat`), extracts and deletes `.code-agent/question.md` and `.code-agent/memory.md` sidecars, preserves `.git/index` timestamps on temporary snapshot index copies so same-second same-size edits are captured deterministically, resolves verification plans (`input.commands` > `.code-agent.json` > `package.json`) with path-traversal protection and process-group `SIGKILL` timeouts, reclaims >24h idle task directories via `collectGarbage`, and applies STS bash soft-guard permission rules in OpenCode config.
   - **Frozen Contracts**:
     - Sandbox Activities (5): `prepareWorkspace`, `runAgent`, `verifyWorkspace`, `snapshotWorkspace`, `cleanupWorkspace`.
     - Snapshot Envelope Format: gzip-compressed UTF-8 JSON `{ version: 1, kind: 'git' | 'scratch', repo?, baseBranch?, baseCommit?, diffBase64?, files?: Array<{ path, mode, contentBase64 }>, opencodeSession?: { sessionId, exportJson }, createdAt }`.
     - Public entrypoints `@temporal-code-agent/sandbox-sts` (`.`, `./main`, `./workflows`).
   - **Guardrail Tests**:
     - [packages/core/test/activities.contract.test.mjs](../packages/core/test/activities.contract.test.mjs) (`createSandboxActivities exposes exactly 5 public sandbox activities`, `callee contract: all 5 sandbox activities match wire input and output shapes`, `caller contract: delegationWorkflow and runUserQuotaWorkflow emit expected wire argument keys`).
     - [packages/core/test/env-and-snapshot.contract.test.mjs](../packages/core/test/env-and-snapshot.contract.test.mjs) (`version 1 snapshot envelopes round-trip git and scratch golden fixtures and reject invalid payloads`).
     - `packages/sandbox-sts/src/snapshot.test.ts`, `packages/sandbox-sts/src/workspace.test.ts`, `packages/sandbox-sts/src/agentRunner.test.ts`, `packages/sandbox-sts/src/verify.test.ts`, `packages/sandbox-sts/src/statefulSetProvider.test.ts`.

---

## 4. Git Hosting, Repository Access Control, and Repository Memory

### Design Intent
Isolate all Git hosting credentials and write operations inside the orchestrator (never exposing Git tokens to sandboxes), serve read-only Git bundles governed by wildcard allowlists or human approval, block sensitive CI/dotfile modifications in returned patches, and distil secret-free repository learnings into `.ai-chat/memory/*.md`.

### Capabilities, Behaviors, and Contracts

1. **Wildcard Repository Allowlists and Cross-Repository Read Access**
   - **Behavior**:
     - `GIT_WRITABLE_REPOS` (unioned with `GIT_ALLOWED_REPOS`) and `GIT_READABLE_REPOS` (unioned with writable) support exact paths (`owner/repo`, `group/sub/repo`), single-level `owner/*`, and recursive `group/**`, rejecting bare or mid-segment wildcards.
     - `sourceFor` returns a `/bundle/<repo>/<branch>` URL (recording `baseCommit` in `extra.bundleBaseCommits` when requested).
     - Built-in MCP tool `request_repo_access` auto-grants allowlisted readable repos or queues up to 8 pending requests per run for human approval.
     - Both sandbox reference checkouts (`referenceRepoDirName`) and `codeAgentWorkflow` prompt notes (`referenceNotePath`) format paths as `refs/<workspaceKey>/<taskId>/<repo with "/" replaced by "__">`, truncating names >200 chars to `180 chars + '-' + sha256(repo).slice(0, 16)`.
   - **Frozen Contracts**:
     - Activity `sourceFor`; built-in MCP tool `request_repo_access`.
   - **Guardrail Tests**:
     - [packages/core/test/env-and-snapshot.contract.test.mjs](../packages/core/test/env-and-snapshot.contract.test.mjs) (`core and sandbox-sts referenceRepoDirName implementations match across <200, =200, and >200 char paths`).
     - `packages/core/src/adapters/repo-access/repoAccess.test.ts`, `packages/core/src/domain/shared/repoPath.test.ts`, `packages/sandbox-sts/src/workspace.test.ts`.

2. **Git Bundles, 3-Way Patch Push, PR/MR Creation, and Repository Memory**
   - **Behavior**:
     - `pushAndOpenPR` verifies `PatchRef` SHA-256 (`ENOENT` → non-retryable `PatchNotFound`; mismatch/oversize → non-retryable `PatchVerificationFailed`), applies the patch (with `git apply --3way` fallback and revise-mode idempotency), blocks `DEFAULT_BLOCKED_PATHS` + `GIT_BLOCKED_PATHS`, pushes `code-agent/*` branches via `GitHubHost` (2-segment repos), `GitLabHost` (multi-segment subgroups), or `SshGitHost` fallback, and deletes the patch blob only after push succeeds.
     - `countAgentRevisions` counts commits by `code-agent@users.noreply.github.com` on `baseBranch..targetBranch` excluding `chore: repository memory`.
     - `proposeRepoMemory` calls `/chat/completions` (`temperature: 0`, 90s timeout, single `401` OAuth refresh retry, optional `REPO_MEMORY_INSTRUCTIONS` ≤ 4,000 chars, preserving original language), filters out secrets and prompt injections, and commits up to 5 `.ai-chat/memory/*.md` files without ever failing the parent run.
   - **Frozen Contracts**:
     - Orchestrator Activities: `pushAndOpenPR`, `branchLinks`, `countAgentRevisions`, `proposeRepoMemory`.
   - **Guardrail Tests**:
     - [packages/core/test/activities.contract.test.mjs](../packages/core/test/activities.contract.test.mjs) (`callee contract: all 36 orchestrator activities match wire input and output shapes`, `caller contract: runCodeAgentWorkflow emits expected wire argument keys to activities`, `pushAndOpenPR throws non-retryable PatchNotFound when patch is missing`).
     - `packages/core/src/adapters/git-host/gitHost.test.ts`, `packages/core/src/adapters/store-memory/filePatchStore.test.ts`, `packages/core/src/adapters/repo-memory/repoMemory.test.ts`.

---

## 5. Controlled LLM Proxy, MCP Gateway, Write Approval, and Token Exchange

### Design Intent
Provide a single orchestrator HTTP gateway (`PROXY_PORT`) authenticated by short-lived `runKey`s so sandboxes never hold upstream LLM keys, static MCP tokens, or user OAuth tokens, while enforcing budgets, per-call write approvals, secret redaction, and `<untrusted-content>` wrapping.

### Capabilities, Behaviors, and Contracts

1. **Orchestrator HTTP Route Table and LLM Quota Proxy**
   - **Frozen Contracts (13 HTTP Routes on `PROXY_PORT`, default `8080`)**:
     1. `GET /health` (query ignored) — No auth → `200` (`ok`).
     2. `POST /mcp` and `POST /mcp/` (query ignored) — Bearer `runKey` → `404` when MCP gateway is disabled, `401` (`{ error: { message } }`) on invalid/expired/revoked key, `405` (`Allow: POST`, JSON-RPC `-32600`) on non-`POST`, `413` (>1 MiB, `-32600`), `400` (invalid JSON `-32700` or batch/missing-id `-32600`), `202` (`notifications/initialized`), `200` (`initialize` protocol `'2025-06-18'`, `ping`, `tools/list`, `tools/call`, or `-32601` unknown method), `500` (`-32603`).
     3. `POST /delegation/steps` (query ignored) — Bearer `runKey`, body ≤ 64 KiB → `200` JSON, `401`, `413`, `400`/`403`/`503`.
     4. `GET /repos` (query ignored) — Bearer `runKey` → `200` `{ repos }` when `REPO_ACCESS_ENABLED=true`, `401`, or `404` when disabled.
     5. `GET /bundle/:repo/:branch[?baseCommit=<40-hex>]` — Bearer `runKey` → `200` `application/octet-stream`, `401`, or `403` (fail-closed on unauthorized repo or unrecorded `baseCommit`).
     6. `POST /workspaces/:id/heartbeat` (query ignored) — Bearer `runKey` + `x-workspace-lease-id` → `200`, `400` (missing header), `401`, `404` (invalid ID / `workspace_not_found`), `403` (`workspace_repo_denied`), `410` (`workspace_expired` / `workspace_destroyed`), `413` (`snapshot_too_large`), or `409` for all other `WorkspaceError` codes (including `workspace_lost`).
     7. `POST /workspaces/:id/snapshots` (query ignored) — Bearer `runKey` + `x-workspace-lease-id` → `201` `PatchRef`, `400`, `401`, `403` (`workspace_repo_denied`), `404`, `410`, `413` (`snapshot_too_large`), or `409` for all other `WorkspaceError` codes.
     8. `GET /workspaces/:id/snapshots/latest` (query ignored) — Bearer `runKey` → `200` `application/gzip`, `401`, `403` (`workspace_repo_denied`), `404`, `410`, `413` (`snapshot_too_large`), `500`, or `409` for all other `WorkspaceError` codes (unified across all `/workspaces/:id/*` routes).
     9. `POST /patches` (query ignored) — Bearer `runKey` → `201` `PatchRef`, `400`, `401`, `413`.
     10. `POST */chat/completions` (query ignored) — Bearer `runKey` → forces configured `model`, caps `max_tokens`, injects `stream_options.include_usage` on streaming requests, retries once on upstream `401` when OAuth refresh is supported, extracts trailing `total_tokens` into `RunKeyStore`, returns `403` (`token_limit_reached`) when exhausted, `401`, or `502`.
     11. `POST /sandbox/:shard/poll` — Bearer shard token → `200` `{ handle, activity, input }`, `204` (no task), `401` (missing token), `403` (wrong token), `404` (invalid shard), `429` (more than 8 open polls of the shard on one replica), or `503` while shutting down.
     12. `POST /sandbox/:shard/heartbeat` — Bearer shard token, `{ handle, details? }` → `200` `{ abort, cancelled }`, `400`, `401`, `403` (wrong token or unknown handle), `404`, or `413` (>4 MiB).
     13. `POST /sandbox/:shard/result` — Bearer shard token, `{ handle }` plus `completed`, `failed`, or `cancelled` → `200`, `400`, `401`, `403`, `404`, `410` (task no longer open), or `413`.
     - Orchestrator Activities: `issueRunKey`, `revokeRunKey`.
   - **Guardrail Tests**:
     - [packages/core/test/http-routes.contract.test.mjs](../packages/core/test/http-routes.contract.test.mjs) (all 8 route contract tests covering the 10 run-key HTTP endpoints and baseline edge cases).
     - `packages/core/src/adapters/http/orchestratorHttpServer.test.ts`, `packages/core/src/adapters/http/sandboxRoutes.test.ts`, `packages/core/test/sandbox-dispatch.temporal.contract.test.mjs`, `packages/core/src/adapters/mcp/gateway.test.ts`.

2. **MCP Gateway, Per-Call Write Approvals, JWE Tickets, and OAuth Token Exchange**
   - **Behavior**:
     - Exposes prefixed `<upstream>__<tool>` tools plus conditional built-ins (`request_repo_access`, `delegation_add_step`), honoring `Math.min(maxCallsPerRun, extra.runMaxCalls)`.
     - `writeApproval: 'per-call'` hashes canonical raw arguments with SHA-256 (max 16 pending, redacted preview ≤ 4,000 chars) and consumes an approved entry only after quota reservation succeeds.
     - Wraps all upstream tool text in `<untrusted-content source="...">`, neutralizes closing tags with `\u200b`, and redacts secrets.
     - Encrypts/decrypts user tickets as compact direct JWE (`alg: 'dir'`, `enc: 'A256GCM'`); caches standard exchanged tokens until 60s before expiry (retrying forced refresh once on single-stage RFC 8693 rejection before marking `reauthRequired`), while `offlineDelegation: true` forces fresh per-call exchange and persists rotated refresh tokens.
   - **Frozen Contracts**:
     - Public entrypoints `@temporal-code-agent/core/ticket` and `@temporal-code-agent/core/tokenExchange`.
   - **Guardrail Tests**:
     - [packages/core/test/exports.contract.test.mjs](../packages/core/test/exports.contract.test.mjs).
     - `packages/core/src/adapters/mcp/gateway.test.ts`, `packages/core/src/adapters/token-exchange/tokenExchangeService.test.ts`, `packages/core/src/adapters/token-exchange/ticket.test.ts`, `packages/core/src/adapters/mcp/config.test.ts`.

---

## 6. Single-Task Code Agent Workflow and Human-in-the-Loop Waits

### Design Intent
Guarantee durable progress for single-task `researcher` and `coder` runs across multi-round verification retries, multi-hour human/reauth/approval waits (with coarse lease renewal to prevent Temporal history bloat), and sandbox node failovers, while guaranteeing ordered resource cleanup on every exit path.

### Capabilities, Behaviors, and Contracts

1. **Workflow Execution, Sandbox Failover, and Six Wait Branches**
   - **Behavior**:
     - Registers `pendingQuestion` / `pendingReauth` Queries and validated `humanAnswer` / `stopRun` / `reauth` Updates (rejecting invalid payloads or state with non-retryable `InvalidUpdate`).
     - Binds workspaces via `verifyWorkspaceLease` (when `workspace.leaseId` + `existingHandle` are delegated by a parent), `claimWorkspaceLease` (when `workspace.workspaceId` is set), or `createWorkspace` (when `workspace` is requested without ID).
     - Retries `isSandboxUnavailableError` up to `MAX_SANDBOX_RETRIES = 2` on fresh runs; throws non-retryable `workspace_lost` on `isWorkspaceLostError` (skipping end-of-run snapshot) and non-retryable `SandboxLostDuringWait` if the shard is lost after resuming from a wait.
     - Waits in priority order (`reauth` → `write_approval` / `repo_access` → `agent_question` → `verify_failed`, plus pre-sandbox `revision_limit`), switching workspace leases to a bounded 25-minute TTL renewed every ≤10 minutes alongside optional user-ticket refresh, and upserting Search Attributes when enabled:
       - `stopRun` returns immediately with `reason: 'stopped'` without pushing.
       - Timeout on `revision_limit`, `agent_question`, or `verify_failed` terminates the run without pushing and returns `reason: 'human_answer_timeout'` (unpatched pre-`ask-human-wait` histories reaching `maxRevisions` return `reason: 'revision_limit'`).
       - Timeout on `write_approval` or `repo_access` automatically rejects pending requests (`'timed out waiting for approval'`), restores short lease TTL, and continues the next agent round; replies that are exactly `approve`/`approved`/`yes`/`ok`/`lgtm`/`核准`/`同意`/`好`/`可以`/`沒問題` (ignoring case, surrounding whitespace, and trailing periods or exclamation marks) approve, and all other replies reject with the reply as reason.
       - Timeout on `reauth` calls `clearReauth` and continues without user credentials.
     - Teardown in `finally` (`nonCancellable`) runs in exact command order: (1) if `!delegatedLease && !lostWorktree`, capture and commit workspace snapshot (reusing active `runKey` or minting a 300s 0-token key with `mcp`, warning and preserving previous snapshot on failure) → (2) unconditionally call `revokeRunKey({ runId, waiting: null })` → (3) if `!delegatedLease`, call `releaseWorkspaceLease` (swallowing errors) → (4) if `!parentOwnedHandle`, call `sandboxProvider.kill` (propagating errors). Post-`finally`, passing non-scratch `coder` runs with changes call `pushAndOpenPR` and optional `proposeRepoMemory`.
   - **Frozen Contracts**:
     - Workflow name: `codeAgentWorkflow`.
     - Queries: `pendingQuestion`, `pendingReauth`; Updates: `humanAnswer`, `stopRun`, `reauth`.
     - Replay `patched()` markers (exact names and sequence): `'ask-human-wait'`, `'token-exchange-ticket'`, `'mcp-write-approval'`, `'repo-access'`, `'repo-memory'`, and `'parent-sandbox-needs-no-source'` (only in the sandbox of a parent).
     - Search Attributes: `ApprovalPending` (`Bool`), `ApprovalGroups` (`KeywordList`), `ReauthPending` (`Bool`).
     - Orchestrator Activities (8): `acceptTicket`, `refreshUserTicket`, `reauthStatus`, `acceptReauthTicket`, `pendingWriteApprovals`, `clearAddedRepos`, `decideWriteApprovals`, `clearReauth`.
     - Public entrypoints `@temporal-code-agent/core/codeAgent` and `@temporal-code-agent/core/workflows`.
   - **Guardrail Tests**:
     - [packages/sandbox-sts/src/replay.test.ts](../packages/sandbox-sts/src/replay.test.ts) (`Worker.runReplayHistory replays recorded discoverSandboxes history and detects missing discovery` and `Worker.runReplayHistory replays all 13 recorded scenario fixtures`: fixtures `code-agent-coder-success.json`, `code-agent-question-answered.json`, `code-agent-verify-failed-answered.json`, `code-agent-reauth.json`, `code-agent-write-and-repo-approval.json`, `code-agent-stopped.json`, `code-agent-cancelled.json`, `code-agent-timeout.json`, `code-agent-workspace-resume-failover.json`).
     - [packages/core/test/workflows-and-json-contracts.contract.test.mjs](../packages/core/test/workflows-and-json-contracts.contract.test.mjs) and [packages/core/test/activities.contract.test.mjs](../packages/core/test/activities.contract.test.mjs).
     - `packages/core/src/adapters/temporal-workflow/workflowBindings.test.ts` and `packages/core/src/usecases/code-agent/waitLoop.test.ts`.

---

## 7. Multi-Step Delegation Workflow and Per-User FIFO Concurrency Quota

### Design Intent
Execute multi-step plans mixing sandbox `agent` steps and child Temporal `workflow` steps on behalf of an offline user under hard-clamped budgets, per-user FIFO concurrency quotas, timer-paused step approvals, and a consecutive-failure circuit breaker, while guaranteeing Backstage result delivery and offline credential revocation at chain end.

### Capabilities, Behaviors, and Contracts

1. **Plan Budgets, Quota Queueing, Timer-Paused Approvals, Dynamic Updates, and Teardown**
   - **Behavior**:
     - Hard-clamps limits via `normalizeDelegationLimits` (`maxSteps ≤ 10`, `maxToolCalls ≤ 40`, `maxTokens ≤ 500000`, `maxExecutionMs ≤ 7200000` [2h], or the ceilings that `verifyGrant` returns as `delegationCeilings` from `DELEGATION_MAX_*`; `approvalTimeoutMs ≤ 86400000` [24h], `circuitBreakerThreshold ≤ 3`, default plan TTL `8h`), rejects `resultDelivery` overrides of `backstageBaseUrl`/`backstageAuthUrl`, verifies grant owner match, accepts offline JWE auth, waits for `quotaSlotGranted` (unless `quota.exempt`), and acquires one shared workspace lease.
     - Enforces the token and tool-call budgets before each step and inside a running step, and the execution-time budget with a timer. A chain whose last step completes is `completed`, also when that step went over a budget. The budgets count `agent` steps only: a `workflow` step has the limits of its own workflow. The reported `usedTokens`, `toolCalls`, and `executionMs` are totals that include child workflows.
     - Runs each `workflow` step for at most 23h, then cancels the child and ends the chain with `execution_timeout`. While the child runs, renews the workspace lease (25m TTL) and calls `extendDelegationRunExpiry`, as in an approval wait, and restores the normal lease TTL afterwards. A failed renewal is logged and tried again.
     - Fails a `workflow` step whose child returns `reason` `human_answer_timeout`, `stopped`, or `revision_limit`. The step `error` has the reason and the child's summary.
     - Replay `patched()` marker: `'delegation-agent-step-limits'`, called once when the workflow starts. Without the marker, a delegation keeps the old rules from start to end: child workflows count toward the budgets and share the 2h timer, their leases are not renewed, the child's `reason` is ignored, and an added `workflow` step needs no approval.
     - Pauses the 2h execution timer during `requiresApproval` waits (up to 24h independent timer with 25m lease renewal and `extendDelegationRunExpiry`); records `status: 'rejected'` and advances to the next step on `reject`; trips the circuit breaker after `circuitBreakerThreshold` consecutive step failures.
     - Supports mid-run validated Updates `approveStep`, `addStep` (requiring `dod` and `entityRef`, rejecting `denyEntities`, duplicate IDs, nested `delegationWorkflow`, and unapproved/spoofed workflow targets; an added `workflow` step or an added step with `publishPr` always waits for approval), `appendMessage`, and `stopDelegation`.
     - After the agent and its checks succeed, billing (`revokeRunKey` → `runToolCallCount`) is `nonCancellable`: within one step, revoke and billing each succeed only once. A stop or a timeout during billing takes effect after it. An activity that used up its retries gets one more try, and the step then fails. After a failed agent or check, both activities run once and the step keeps its error.
     - Replay `patched()` marker: `'delegation-finished-chain-completes'`, called only when a completed step went over the token or tool-call budget. Without the marker, the chain ends there as `failed`, also after its last step.
     - Replay `patched()` marker: `'delegation-bill-once'`, called after the agent and its checks succeed. Without the marker, billing is cancellable, and an interrupted billing starts again from `revokeRunKey`.
     - Executes child workflows at deterministic ID `${workflowId}/step-${idx + 1}-${step.id}`, passing workspace lease handles when `target.passWorkspaceLease === true` and minting child-bound `internal-child-v1.` grants and re-encrypted JWE tickets via `prepareChildDelegation`. In a verified delegation, an agent step with `publishPr` runs as such a child of `codeAgentWorkflow` (replay marker `'delegation-publish-pr-child'`).
     - `finalizeChain` (`nonCancellable`) runs in exact order: (1) mint 300s 0-token key (without `mcp`), capture/commit snapshot, revoke temp key in inner `finally` without clearing offline ticket, then `sandboxProvider.kill` (swallowing errors) **before** `releaseWorkspaceLease` (swallowing errors) → (2) set `resultFinalized = true` → (3) call `deliverDelegationResult` (enforcing both `record.initiator === owner` and `Boolean(tokenSub) && tokenSub === owner`, rejecting missing/mismatched `sub` with non-retryable `DelegationOwnerMismatch` before invoking Backstage Actions API) → (4) call `revokeDelegationAuth` → (5) call `releaseQuotaSlot` or `cancelQuotaRequest`.
     - `userQuotaWorkflow` (`delegation-quota:<owner.trim().toLowerCase()>`) grants up to `maxConcurrent` (default `2`, range `1..20`) slots in strict FIFO order, evicts closed active workflows every 5 minutes via `isWorkflowRunning`, exits after 10 minutes idle, and calls `continueAsNew` at 500 handled events.
   - **Frozen Contracts**:
     - Workflow names: `delegationWorkflow`, `userQuotaWorkflow`.
     - Workflow ID formulas: `quotaWorkflowIdFor(owner)` = `` `delegation-quota:${owner.trim().toLowerCase()}` ``; child workflow ID = `` `${workflowId}/step-${idx + 1}-${step.id}` ``.
     - `delegationWorkflow` Query: `delegationStatus`; Signal: `quotaSlotGranted`; Validated Updates: `approveStep` (`NotWaitingForApproval`, `ApprovalAlreadyDecided`, `InvalidApproval`, `StepIdMismatch`, `InputHashMismatch`), `addStep` (`DelegationEnded`, `InvalidStep`, `StepBudgetExceeded`, `DuplicateStepId`), `appendMessage` (`DelegationEnded`, `InvalidMessage`), `stopDelegation` (`DelegationEnded`, `InvalidStopReason`).
     - `userQuotaWorkflow` Query: `quotaState`; Signals: `requestQuotaSlot`, `releaseQuotaSlot`, `cancelQuotaRequest`.
     - Orchestrator Activities (10): `acceptDelegationAuth`, `extendDelegationRunExpiry`, `prepareChildDelegation`, `revokeDelegationAuth`, `runToolCallCount`, `deliverDelegationResult`, `requestQuotaSlot`, `releaseQuotaSlot`, `cancelQuotaRequest`, `isWorkflowRunning`.
     - Public entrypoints `@temporal-code-agent/core/delegation`, `@temporal-code-agent/core/delegationTypes`, `@temporal-code-agent/core/userQuota`, and `@temporal-code-agent/core/delegationActivities`.
   - **Guardrail Tests**:
     - [packages/sandbox-sts/src/replay.test.ts](../packages/sandbox-sts/src/replay.test.ts) (`delegation-multistep-full.json`, `delegation-agent-step-limits.json`, `delegation-circuit-breaker-and-stop.json`, `delegation-stopped.json`, `user-quota-fifo-queue.json`).
     - [packages/core/test/workflows-and-json-contracts.contract.test.mjs](../packages/core/test/workflows-and-json-contracts.contract.test.mjs) and [packages/core/test/activities.contract.test.mjs](../packages/core/test/activities.contract.test.mjs) (including `deliverDelegationResult rejects non-JWT or sub-less exchanged token with DelegationOwnerMismatch`).
     - `packages/core/src/adapters/temporal-workflow/delegation.temporal.test.ts` and `packages/core/src/adapters/temporal-activities/delegation.test.ts`.

---

## 8. Process Composition Roots and Public Package Entrypoints

### Design Intent
Assemble stores, the HTTP proxy/MCP gateway, periodic background sweeps, and the orchestrator worker and the sandbox task loop at process startup while exposing stable package subpaths across all four workspace packages.

### Capabilities, Behaviors, and Contracts

1. **Worker Entrypoints and 25 Public Package Subpaths**
   - **Behavior**:
     - `startOrchestrator` initializes stores, runs 5-minute expiry sweeps (including orphaned workspace snapshot blobs), starts the HTTP server on `PROXY_PORT`, and runs the Temporal worker on `'code-agent'`.
     - `startSandboxWorker` starts the hourly 24-hour workspace GC timer and takes the tasks of `'agent-sandbox-<shard>'` from the orchestrator (`POST /sandbox/<shard>/{poll,heartbeat,result}`), with the token in `SANDBOX_AUTH_TOKEN_FILE`; the sandbox opens no connection to Temporal.
   - **Frozen Contracts**:
     - `@temporal-code-agent/core` (20 `exports` subpaths): `.`, `./main`, `./config`, `./sandboxAuth`, `./truncate`, `./provider`, `./agentRunner`, `./codeAgent`, `./workflows`, `./grant`, `./activities`, `./tokenExchange`, `./ticket`, `./workspaceTypes`, `./workspace`, `./delegation`, `./delegationTypes`, `./userQuota`, `./contractValidator`, `./delegationActivities` — and all runtime symbol names exported by each subpath.
     - `@temporal-code-agent/sandbox-sts` (3 `exports` subpaths): `.`, `./main`, `./workflows` (`codeAgentWorkflow`, `delegationWorkflow`, `userQuotaWorkflow`).
     - `@temporal-code-agent/grant-backstage` (`main: "dist/index.js"`): `BackstageGrantVerifier`.
     - `@temporal-code-agent/auth-keycloak` (`main: "dist/index.js"`): `ACCESS_TOKEN_TYPE`, `TOKEN_EXCHANGE_GRANT`, `KeycloakTokenExchangeAdapter`, `loadKeycloakTokenExchangeConfig`, `createKeycloakTokenExchangeFromEnv`.
   - **Guardrail Tests**:
     - [packages/core/test/exports.contract.test.mjs](../packages/core/test/exports.contract.test.mjs) (`package.json exports map counts and main entrypoints match contract` and `all 25 public entrypoints expose the exact expected runtime export keys`).
     - [.github/workflows/ci.yml](../.github/workflows/ci.yml) (`Bundle Temporal workflow code`, `Verify core and sandbox-sts work without Backstage package`, `Hardened read-only container smoke tests`, and `Check for lingering TODO(refactor) markers`).

Back to the [documentation index](./README.md).
