# Architecture

This document describes the architecture of `temporal-code-agent`, including workspace package boundaries, the four-layer Clean Architecture inside `packages/core/src`, Temporal SDK and environment isolation rules, workflow lifecycles, public entrypoints, and guidelines for adding new code.

## Workspace Packages

The repository is an npm workspaces monorepo with four private packages. No additional packages are introduced; all internal layering lives inside `packages/core/src`.

| Package | Directory | Role |
|---|---|---|
| `@temporal-code-agent/core` | [`packages/core`](../packages/core) | Orchestrator worker, workflows, LLM proxy, MCP gateway, Git host adapters, external store backends (`memory` / `postgres`), and pluggable port interfaces. Zero Backstage dependencies. |
| `@temporal-code-agent/sandbox-sts` | [`packages/sandbox-sts/src/README.md`](../packages/sandbox-sts/src/README.md) | StatefulSet sandbox worker (`OpenCodeRunner`, git worktree locking, gzip workspace snapshots, verification runner, 5 sandbox activities, and workflow bundle). |
| `@temporal-code-agent/grant-backstage` | [`packages/grant-backstage/src/README.md`](../packages/grant-backstage/src/README.md) | Standalone Backstage v1 HMAC-SHA256 `GrantVerifier` adapter using `node:crypto` with zero Backstage npm dependencies. |
| `@temporal-code-agent/auth-keycloak` | [`packages/auth-keycloak/src/README.md`](../packages/auth-keycloak/src/README.md) | Keycloak OAuth 2.0 refresh, RFC 8693 token exchange, Backstage `keycloak-bearer` secondary exchange, and token revocation adapter. |

Package dependency rules are strictly enforced by `scripts/check-boundaries.mjs`:

- `core` never depends on `sandbox-sts`, `grant-backstage`, or `auth-keycloak`.
- `sandbox-sts`, `grant-backstage`, and `auth-keycloak` depend only on public subpath exports of `@temporal-code-agent/core` and never on each other.

![Architecture Layers and Runtime Isolation](./images/architecture-layers.excalidraw.svg)

## Four-Layer Architecture in `packages/core/src`

Inside `packages/core/src`, code is organized into four shallow layers with strict unidirectional dependencies:

```text
infra  →  adapters  →  usecases  →  domain
```

| Layer | Directory | Responsibility | Allowed Imports |
|---|---|---|---|
| **Domain** | `packages/core/src/domain/` | Pure business types, constants, validation, security helpers, and ledger/workspace state transition rules. | Other `domain/*` modules only (with `domain/shared` depending on nothing). |
| **Use Cases** | `packages/core/src/usecases/` | Application orchestration for code-agent runs, multi-step delegations, per-user FIFO quotas, workspace lifecycle, and external port interfaces. | `domain/*` and `usecases/ports` (plus `usecases/workspace/leaseMath` where specified). |
| **Adapters** | `packages/core/src/adapters/` | I/O implementations, protocol servers/clients, persistence backends, environment parsing, and Temporal SDK bindings. | `domain/*`, `usecases/*`, explicitly permitted sibling adapters, and runtime SDKs/Node built-ins. |
| **Infra** | `packages/core/src/infra/` | Outermost process composition root that initializes stores, HTTP servers, periodic expiry sweeps, and the Temporal worker. | `domain/*`, `usecases/*`, `adapters/*`, `@temporalio/{client,worker}`. Never imported by any inner layer. |

### Runtime Isolation: Temporal SDK & `process.env`

The Temporal workflow bundle runs inside a deterministic V8 isolate without Node.js APIs or environment variables. Boundary rules isolate runtime dependencies as follows:

- **`domain/*` and `usecases/*`**: zero `node:*` imports, zero `process.env` reads, and zero `@temporalio/*` imports.
- **`adapters/temporal-workflow/`**: the **only** directory allowed to import `@temporalio/workflow`. It binds Temporal workflow primitives (`proxyActivities`, `sleep`, `condition`, `defineSignal`, `defineQuery`, `defineUpdate`, `CancellationScope`, `continueAsNew`) into `usecases/{code-agent,delegation,quota}`. It must never import Node `adapters/*` or `node:*`.
- **Node `adapters/*`**: may use `node:*` built-ins and `@temporalio/activity` (where activities or activity failure mappings are implemented).
- **`adapters/temporal-client/` and `infra/`**: may import `@temporalio/client` (and `infra/` may import `@temporalio/worker`).
- **`adapters/env-config/`**: parses and validates the shared `process.env` settings into typed configuration objects. Some adapters also read settings that only they use: `git-cli`, `git-host`, `grant`, `mcp`, `repo-memory`, `store-memory`, and `temporal-client`. `domain/` and `usecases/` never read `process.env`.

`scripts/check-boundaries.mjs` checks the layer direction, the first two rules above, and that `domain/shared` does not import other `domain/*` modules. The rules are in `scripts/layer-rules.mjs`. Test files are not checked.

### Documented Layering Exception

- **`isSandboxUnavailableError` in `usecases/ports/sandboxProvider.ts`**: intentionally remains in the `usecases/ports` layer rather than being moved into a Temporal adapter. It is part of the public `@temporal-code-agent/core/provider` subpath contract, encodes `SandboxProvider` port error semantics (whether failover to another sandbox shard is safe), and has zero `@temporalio/*` imports.

## Module Map

![packages/core/src Module Map and Public Exports](./images/module-map.excalidraw.svg)

### `packages/core/src` Modules (29)

| Module | Layer | Responsibility & Allowed Dependencies |
|---|---|---|
| [`domain/shared`](../packages/core/src/domain/shared/README.md) | domain | Shared pure constants, repo/branch path validation, pure-TS SHA-256 `referenceRepoDirName`, rendezvous hashing, Unicode-safe head/tail truncation (`constants.ts`, `repoPath.ts`, `rendezvous.ts`, `truncate.ts`, `coderResult.ts`, `record.ts`, `errorMessage.ts`, `workflowFailure.ts`). Deps: none. |
| [`domain/contracts`](../packages/core/src/domain/contracts/README.md) | domain | Workflow input envelope validation and lightweight JSON Schema draft-07 contract validator (`input.ts`, `contractValidator.ts`). Deps: `domain/{shared,workspace,delegation}`. |
| [`domain/workspace`](../packages/core/src/domain/workspace/README.md) | domain | First-class workspace types, error codes, and pure lease/expiry/owner-isolation state transition functions (`types.ts`, `rules.ts`). Deps: `domain/shared`. |
| [`domain/ledger`](../packages/core/src/domain/ledger/README.md) | domain | Runtime ledger store port interfaces and pure quota, idempotent usage accounting, JTI replay-protection, and cascading expiry rules (`ports.ts`, `rules.ts`, `sweep.ts`). Deps: `domain/shared`, `domain/workspace`. |
| [`domain/security`](../packages/core/src/domain/security/README.md) | domain | Secret redaction, `<untrusted-content>` wrapping, blocked-path and repo allowlist matching, approval record transitions, and approval reply parsing without `node:crypto` (`redact.ts`, `untrustedWrap.ts`, `blockedPaths.ts`, `repoAllowlist.ts`, `approvalRecords.ts`, `approvalDecision.ts`). Deps: `domain/shared`. |
| [`domain/delegation`](../packages/core/src/domain/delegation/README.md) | domain | Delegation and per-user quota pure types, workflow ID formulas, hard-ceiling limit clamping, step definition validation, and whole-plan validation (`types.ts`, `plan.ts`). Deps: `domain/shared`, `domain/workspace`. |
| [`usecases/ports`](../packages/core/src/usecases/ports/README.md) | usecases | External port interfaces (`sandboxProvider.ts`, `agentRunner.ts`, `gitHost.ts`, `grantVerifier.ts`, `tokenExchange.ts`, `orchestratorActivities.ts`, `workflowRuntime.ts`), including `isSandboxUnavailableError`. Deps: `domain/*`, `usecases/workspace` (types only). |
| [`usecases/workspace`](../packages/core/src/usecases/workspace/README.md) | usecases | Workspace store coordination, snapshot blob cleanup, injected repo access checks, and wait-period lease renewal math (`workspaceService.ts`, `leaseMath.ts`). Deps: `domain/*`, `usecases/ports`. |
| [`usecases/code-agent`](../packages/core/src/usecases/code-agent/README.md) | usecases | Single-task researcher/coder orchestration across workspace binding, failover, verify loops, six waits, teardown, and PR/memory delivery (`runCodeAgent.ts`, `runState.ts`, `runKeys.ts`, `runText.ts`, `humanWaits.ts`, `waitLoop.ts`, `workspaceSession.ts`, `teardownAndDeliver.ts`). Deps: `domain/*`, `usecases/ports`, `usecases/workspace/leaseMath`. |
| [`usecases/delegation`](../packages/core/src/usecases/delegation/README.md) | usecases | Multi-step delegation orchestration across quota queueing, budget/circuit-breaker guards, timer-paused step approvals, agent/child steps, dynamic step additions, and 5-step finalization (`runDelegation.ts`, `delegationRun.ts`, `delegationMessages.ts`, `chainWorkspace.ts`, `stepRunner.ts`, `stepSpec.ts`, `stepApprovalWait.ts`, `finalizeChain.ts`, `addStep.ts`). Deps: `domain/*`, `usecases/ports`, `usecases/workspace/leaseMath`. |
| [`usecases/quota`](../packages/core/src/usecases/quota/README.md) | usecases | Per-user FIFO concurrency quota queueing, liveness eviction, idle exit, and `continueAsNew` rollover (`runUserQuota.ts`). Deps: `domain/*`, `usecases/ports`. |
| [`adapters/env-config`](../packages/core/src/adapters/env-config/README.md) | adapters (Node) | Parses and validates `process.env` into typed configuration objects and wires `./config` and `./workspace` entrypoints (`configEntry.ts`, `workspaceEntry.ts`, `repoAllowlistEnv.ts`, `delegationEnv.ts`, `parse.ts`). Deps: `domain/*`, `usecases/workspace`. |
| [`adapters/store-memory`](../packages/core/src/adapters/store-memory/README.md) | adapters (Node) | In-memory ledger/workspace stores and local patch files delegating rules to `domain/{workspace,ledger}/rules`, plus the workspace operation flow shared by both backends (`memoryStores.ts`, `filePatchStore.ts`, `baseWorkspaceStore.ts`). Deps: `domain/*`, `adapters/env-config`, `node:{crypto,fs,path}`. |
| [`adapters/store-postgres`](../packages/core/src/adapters/store-postgres/README.md) | adapters (Node) | PostgreSQL store backend (9-table DDL, advisory locks, `SELECT ... FOR UPDATE`) invoking shared `domain` pure rules (`schema.ts`, `transaction.ts`, `postgresWorkspaceStore.ts`, `postgresLedgerStores.ts`). Deps: `domain/*`, `adapters/store-memory/{filePatchStore,baseWorkspaceStore}`, `pg`, `node:crypto`. |
| [`adapters/sandbox-fake`](../packages/core/src/adapters/sandbox-fake/README.md) | adapters (Node) | In-memory `FakeSandboxProvider` test double (`fakeProvider.ts`). Deps: `domain/*`, `usecases/ports`. |
| [`adapters/grant`](../packages/core/src/adapters/grant/README.md) | adapters (Node) | Environment-configured grant verifier wiring and `internal-child-v1.` HMAC grant minting/verification (`grantEnv.ts`, `internalChildGrant.ts`). Deps: `domain/*`, `usecases/ports`, `adapters/store-memory`, `node:crypto`, `@temporalio/activity`. |
| [`adapters/token-exchange`](../packages/core/src/adapters/token-exchange/README.md) | adapters (Node) | AES-256-GCM compact JWE user ticket encryption/decryption, intake verification, and OAuth token exchange caching/refresh (`ticket.ts`, `ticketIntake.ts`, `tokenExchangeService.ts`). Deps: `domain/*`, `usecases/ports`, `node:crypto`. |
| [`adapters/llm-client`](../packages/core/src/adapters/llm-client/README.md) | adapters (Node) | Upstream LLM authentication and `/chat/completions` forwarding with single `401` refresh retry (`llmAuth.ts`). Deps: `domain/*`, `adapters/env-config`, `adapters/token-exchange/ticket`. |
| [`adapters/git-cli`](../packages/core/src/adapters/git-cli/README.md) | adapters (Node) | Local `git` subprocess wrapper for bare mirrors, bundles, 3-way patch apply, blocked-path checks, and revision counting (`gitCli.ts`). Deps: `domain/*`, `usecases/ports`, `adapters/git-host`, `adapters/env-config`, `node:{child_process,fs,path,util}`, `@temporalio/activity`. |
| [`adapters/git-host`](../packages/core/src/adapters/git-host/README.md) | adapters (Node) | GitHub App, GitLab Token, and local SSH `GitHost` adapters (`common.ts`, `github.ts`, `gitlab.ts`, `ssh.ts`, `index.ts`). Deps: `domain/*`, `usecases/ports`, `adapters/env-config`, `node:{crypto,fs}`. |
| [`adapters/repo-access`](../packages/core/src/adapters/repo-access/README.md) | adapters (Node) | Cross-repository access requests (`request_repo_access`), bundle/`baseCommit` download auth, and audit recording (`repoAccess.ts`). Deps: `domain/*`, `usecases/ports`, `adapters/{env-config,git-host}`, `node:crypto`. |
| [`adapters/repo-memory`](../packages/core/src/adapters/repo-memory/README.md) | adapters (Node) | Reads `.ai-chat/memory/*.md` entries and distils, filters, and commits new repository memories after coder pushes (`repoMemory.ts`). Deps: `domain/*`, `usecases/ports`, `adapters/{env-config,llm-client,git-cli,git-host}`. |
| [`adapters/mcp`](../packages/core/src/adapters/mcp/README.md) | adapters (Node) | Stateless MCP Streamable HTTP JSON-RPC gateway, SHA-256 write-approval recording, and upstream MCP HTTP/SSE client (`gateway.ts`, `limits.ts`, `runContext.ts`, `writeApprovalStore.ts`, `upstreamClient.ts`, `upstreamAuth.ts`, `config.ts`). Deps: `domain/*`, `usecases/*`, `adapters/{env-config,grant,token-exchange,repo-access}`, `node:{crypto,fs,http}`. |
| [`adapters/http`](../packages/core/src/adapters/http/README.md) | adapters (Node) | Serves all 13 orchestrator HTTP routes and streaming LLM `/chat/completions` quota proxy via declarative router and shared middleware (`router.ts`, `llmProxyHandler.ts`, `orchestratorHttpServer.ts`). Deps: `domain/*`, `usecases/*`, `adapters/{store-memory,llm-client,git-cli,repo-access,mcp}`, `node:http`. |
| [`adapters/backstage-delivery`](../packages/core/src/adapters/backstage-delivery/README.md) | adapters (Node) | Fresh Backstage user token exchange, owner verification, and finalized delegation result delivery to Backstage Actions API (`deliverResult.ts`). Deps: `domain/*`, `usecases/ports`, `adapters/{token-exchange,env-config}`, `@temporalio/activity`. |
| [`adapters/temporal-client`](../packages/core/src/adapters/temporal-client/README.md) | adapters (Node) | Live sandbox task queue discovery (with DNS fallback) and quota workflow signal/query client (`discovery.ts`, `quotaClient.ts`). Deps: `domain/*`, `usecases/ports`, `adapters/temporal-workflow/messages`, `@temporalio/client`, `node:dns`. |
| [`adapters/sandbox-dispatch`](../packages/core/src/adapters/sandbox-dispatch/README.md) | adapters (Node) | Polls the `agent-sandbox-<N>` activity queues for the sandboxes and reports their heartbeats and results to Temporal (`sandboxDispatcher`). |
| [`adapters/temporal-activities`](../packages/core/src/adapters/temporal-activities/README.md) | adapters (Node) | Wraps services and use cases into the 36 public Temporal activities and maps domain errors to `ApplicationFailure` codes (`grantAndKey.ts`, `workspace.ts`, `gitAndMemory.ts`, `humanAndApproval.ts`, `delegation.ts`, `index.ts`). Deps: `domain/*`, `usecases/*`, Node `adapters/*`, `node:crypto`, `@temporalio/activity`. |
| [`adapters/temporal-workflow`](../packages/core/src/adapters/temporal-workflow/README.md) | adapters (Workflow) | Sole `@temporalio/workflow` adapter defining message tokens and binding Temporal primitives into `usecases/{code-agent,delegation,quota}` (`messages.ts`, `temporalRuntime.ts`, `codeAgentEntry.ts`, `delegationEntry.ts`, `delegationTypesEntry.ts`, `userQuotaEntry.ts`, `workflowBindings.ts`). Deps: `domain/*`, `usecases/*`, `@temporalio/workflow`. |
| [`infra`](../packages/core/src/infra/README.md) | infra | Outermost process composition root initializing stores, HTTP gateway, periodic expiry sweeps, and Temporal orchestrator worker (`storeFactory.ts`, `startOrchestrator.ts`). Deps: `domain/*`, `usecases/*`, `adapters/*`, `@temporalio/{client,worker}`. |

### Companion Packages (3)

| Package `src/` | Responsibility & Allowed Dependencies |
|---|---|
| [`packages/sandbox-sts/src`](../packages/sandbox-sts/src/README.md) | StatefulSet sandbox worker, git worktree locking, 24h task-level GC, `version: 1` gzip snapshots with OpenCode session export/import, `OpenCodeRunner` with STS soft guard, verification runner, 5 sandbox activities, and workflow bundle. Deps: `@temporal-code-agent/core` public subpaths, `@temporalio/*`. |
| [`packages/grant-backstage/src`](../packages/grant-backstage/src/README.md) | Backstage v1 HMAC-SHA256 async-task grant verifier (`index.ts`, `grantVerifier.ts`, `v1Grant.ts`). Deps: `@temporal-code-agent/core/grant`. |
| [`packages/auth-keycloak/src`](../packages/auth-keycloak/src/README.md) | Keycloak OAuth 2.0 refresh, RFC 8693 token exchange, Backstage `keycloak-bearer` secondary exchange, and token revocation (`index.ts`, `keycloakAdapter.ts`). Deps: `@temporal-code-agent/core/{tokenExchange,ticket}`. |

## Public `package.json` Entrypoints (25)

Public package export subpaths remain backward-compatible across the refactoring. Every subpath maps directly to its target module:

| Package | Export Subpath | Target Layer / Module |
|---|---|---|
| `@temporal-code-agent/core` | `.` | `infra/startOrchestrator.ts` |
| `@temporal-code-agent/core` | `./main` | `infra/startOrchestrator.ts` |
| `@temporal-code-agent/core` | `./config` | `adapters/env-config/configEntry.ts` |
| `@temporal-code-agent/core` | `./sandboxAuth` | `adapters/env-config/sandboxAuth.ts` |
| `@temporal-code-agent/core` | `./truncate` | `domain/shared/truncate.ts` |
| `@temporal-code-agent/core` | `./provider` | `usecases/ports/sandboxProvider.ts` |
| `@temporal-code-agent/core` | `./agentRunner` | `usecases/ports/agentRunner.ts` |
| `@temporal-code-agent/core` | `./codeAgent` | `adapters/temporal-workflow/codeAgentEntry.ts` |
| `@temporal-code-agent/core` | `./workflows` | `adapters/temporal-workflow/workflowBindings.ts` |
| `@temporal-code-agent/core` | `./grant` | `adapters/grant/grantEnv.ts` |
| `@temporal-code-agent/core` | `./activities` | `adapters/temporal-activities/index.ts` |
| `@temporal-code-agent/core` | `./tokenExchange` | `adapters/token-exchange/tokenExchangeService.ts` |
| `@temporal-code-agent/core` | `./ticket` | `adapters/token-exchange/ticket.ts` |
| `@temporal-code-agent/core` | `./workspaceTypes` | `domain/workspace/types.ts` |
| `@temporal-code-agent/core` | `./workspace` | `adapters/env-config/workspaceEntry.ts` |
| `@temporal-code-agent/core` | `./delegation` | `adapters/temporal-workflow/delegationEntry.ts` |
| `@temporal-code-agent/core` | `./delegationTypes` | `adapters/temporal-workflow/delegationTypesEntry.ts` |
| `@temporal-code-agent/core` | `./userQuota` | `adapters/temporal-workflow/userQuotaEntry.ts` |
| `@temporal-code-agent/core` | `./contractValidator` | `domain/contracts/contractValidator.ts` |
| `@temporal-code-agent/core` | `./delegationActivities` | `adapters/temporal-activities/delegation.ts` |
| `@temporal-code-agent/sandbox-sts` | `.` | `packages/sandbox-sts/src/main.ts` |
| `@temporal-code-agent/sandbox-sts` | `./main` | `packages/sandbox-sts/src/main.ts` |
| `@temporal-code-agent/sandbox-sts` | `./workflows` | `packages/sandbox-sts/src/workflows.ts` |
| `@temporal-code-agent/grant-backstage` | `.` | `packages/grant-backstage/src/index.ts` |
| `@temporal-code-agent/auth-keycloak` | `.` | `packages/auth-keycloak/src/index.ts` |

## Workflow Lifecycles

### `codeAgentWorkflow`

Single-task execution validates input and grant credentials, binds a workspace (named or scratch mode with owner isolation), selects a live sandbox via rendezvous shard failover, and runs the `researcher` or `coder` multi-round verification loop. Any of six human, re-authentication, or approval wait branches suspend inside `waitLoop.ts` while holding a bounded 25-minute workspace lease TTL renewed every ≤10 minutes. Every exit path runs `teardownCodeAgentRun` inside `nonCancellable`, followed by post-cleanup `pushAndOpenPR` and `proposeRepoMemory` for coder runs.

![codeAgentWorkflow Execution Lifecycle](./images/code-agent-workflow.excalidraw.svg)

### `delegationWorkflow`

Multi-step delegation hard-clamps plan limits, verifies the offline JWE ticket, waits in the owner's FIFO quota queue, acquires a shared workspace lease, and executes sequential `agent` and child `workflow` steps guarded by frozen budgets, circuit breakers, and validated `addStep` updates. Independent 24-hour step approval waits pause the 2-hour execution timer. Every exit path executes the centralized five-step `finalizeDelegationChain` inside `CancellationScope.nonCancellable`: snapshot/release → `resultFinalized = true` → Backstage result delivery → IdP token revocation → quota slot release.

![delegationWorkflow Execution Lifecycle](./images/delegation-workflow.excalidraw.svg)

### `userQuotaWorkflow`

Each owner's concurrency queue runs at workflow ID `delegation-quota:<owner>`. It processes `requestQuotaSlot`, `releaseQuotaSlot`, and `cancelQuotaRequest` signals in strict FIFO order, notifies promoted callers via the external `quotaSlotGranted` signal, runs 5-minute `isWorkflowRunning` liveness sweeps to evict dead callers, exits cleanly after 10 minutes idle, and rolls over via `continueAsNew` at 500 events while preserving active and queued state.

![userQuotaWorkflow FIFO Concurrency Queue](./images/user-quota-workflow.excalidraw.svg)

## Key Design Patterns

### Centralized `nonCancellable` Teardown

Both long-running workflows centralize resource release in a single module executed inside `CancellationScope.nonCancellable`:

- `usecases/code-agent/teardownAndDeliver.ts` guarantees ordered teardown (`snapshot → revokeRunKey(waiting: null) → releaseWorkspaceLease → sandbox.kill`) before post-cleanup PR creation and repository memory commits.
- `usecases/delegation/finalizeChain.ts` enforces the five-step teardown ordering (`snapshot + temp key revoke → sandbox.kill → releaseWorkspaceLease` → `resultFinalized = true` → external result delivery → IdP token revocation → quota release).

### Dual-Backend Stores Sharing Pure Domain Rules

`adapters/store-memory` and `adapters/store-postgres` implement the same `domain/ledger/ports.ts` contracts without duplicating business logic:

- `store-memory` acquires synchronous in-process access and calls `domain/workspace/rules.ts` and `domain/ledger/rules.ts`.
- `store-postgres` acquires PostgreSQL advisory locks or `SELECT ... FOR UPDATE` row locks inside a transaction, loads the current row state, invokes the exact same pure functions in `domain/{workspace,ledger}/rules.ts`, and persists the resulting transition.

Workspace operations go one step further: `adapters/store-memory/baseWorkspaceStore.ts` runs each one once for both backends (lock, check the owner, expire or purge, apply one rule, save). A backend provides only locking, storage, listing, and sweeping. It lives in an adapter because it creates random ids with `node:crypto`.

## Where New Code Goes & Anti-Goals

### Placement Guide

- **Pure validation, hashing, path rules, redaction, or state-transition math** → `domain/<module>/` (no Node I/O, no `process.env`, no Temporal SDK).
- **New workflow orchestration step or wait branch** → `usecases/{code-agent,delegation,quota}/`, wired through `usecases/ports/` interfaces.
- **New Temporal signal, query, update, or `proxyActivities` binding** → `adapters/temporal-workflow/`.
- **New environment variable** → `adapters/env-config/` (and document it in [`docs/configuration.md`](./configuration.md) so `scripts/check-docs.mjs` passes).
- **New HTTP route** → declarative route table in `adapters/http/router.ts`.
- **New persistence operation** → port in `domain/ledger/ports.ts`, pure transition in `domain/{workspace,ledger}/rules.ts`, and matching implementations in both `adapters/store-memory/` and `adapters/store-postgres/`.
- **New external integration (Git host, IdP, grant verifier, sandbox runtime)** → implement the corresponding `usecases/ports/` interface in a focused adapter directory or companion package, and wire it in `infra/`.

### Anti-Goals

To keep the codebase small, readable, and easy to navigate, avoid introducing:

- Dependency injection containers or decorator-based IoC frameworks.
- Controller classes wrapping plain HTTP handler functions.
- Generic command/event buses or mediator layers.
- Redundant DTO mapper layers when existing domain types already match the wire shape.
- Speculative interfaces with only a single hypothetical future caller.

Back to the [documentation index](./README.md).
