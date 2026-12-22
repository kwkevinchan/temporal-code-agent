# temporal-code-agent

Temporal-based coding agent worker split into an orchestrator (holds LLM credentials, git credentials, and grant verification) and isolated sandbox workers (no secrets, network-restricted, short-lived per-run proxy keys).

## Packages

| Package | Description |
|---|---|
| [`@temporal-code-agent/core`](./packages/core) | Orchestrator worker, LLM proxy, GitHost integrations (GitHub App / GitLab Token / SSH), pluggable `GrantVerifier` and `SandboxProvider` interfaces, and external store adapters (memory / PostgreSQL). Zero Backstage dependencies. |
| [`@temporal-code-agent/sandbox-sts`](./packages/sandbox-sts) | StatefulSet `SandboxProvider`, sandbox Temporal activities, workspace locking, verification runner, and `OpenCodeRunner`. |
| [`@temporal-code-agent/grant-backstage`](./packages/grant-backstage) | Optional `GrantVerifier` adapter for Backstage AI Chat v1 HMAC-SHA256 grants (standalone `node:crypto`, zero Backstage npm dependencies). |
| [`@temporal-code-agent/auth-keycloak`](./packages/auth-keycloak) | Keycloak OAuth 2.0 token exchange, refresh, and Backstage `keycloak-bearer` secondary exchange adapter. |

## Layout

- `packages/` — npm workspaces monorepo (`core`, `sandbox-sts`, `grant-backstage`, `auth-keycloak`)
- `docs/` — configuration reference and feature guides
- `charts/temporal-code-agent/` — Helm chart for Kubernetes
- `deploy/` — `docker-compose.yaml` for local runs
- `examples/` — optional examples:
  - `examples/sandbox-pg/` — isolated disposable PostgreSQL for repository test suites
  - `examples/backstage/` — Backstage `TemporalWorkflow` entities (`code-agent` and `delegation`), agent skill definition, and an MCP gateway sample
  - `examples/github-action/` — GitHub Actions workflows that start `codeAgentWorkflow` on an issue label, or revise an existing `code-agent/*` pull request from review comments, a failed CI run, or the `code-agent-fix` label
  - `.gitlab/code-agent/` — GitLab CI job that starts a revise run when a merge request has the `code-agent-fix` label
- `Dockerfile` — two targets: `orchestrator` (git, ssh) and `sandbox` (git, OpenCode)

## Install on Kubernetes

The project ships as two images and a Helm chart. The npm packages are not published.

| Artifact | Location |
|---|---|
| Orchestrator image | `ghcr.io/kwkevinchan/temporal-code-agent/orchestrator:<version>` |
| Sandbox image | `ghcr.io/kwkevinchan/temporal-code-agent/sandbox:<version>` |
| Helm chart | `oci://ghcr.io/kwkevinchan/temporal-code-agent/charts/temporal-code-agent` |

Both images are built for `linux/amd64` and `linux/arm64` from a `v*` tag.

You need Kubernetes 1.28 or later (the sandbox shard comes from the `apps.kubernetes.io/pod-index` label) and a reachable Temporal server. The chart does not install Temporal or Postgres.

```sh
kubectl create namespace code-agent
kubectl -n code-agent create secret generic llm \
  --from-literal=LLM_BASE_URL=https://llm.example.com/v1 \
  --from-literal=LLM_API_KEY=... \
  --from-literal=LLM_MODEL=example/model
kubectl -n code-agent create secret generic gitlab-token --from-file=token=./gitlab-token

# While the chart is private, log in first: helm registry login ghcr.io
helm install code-agent oci://ghcr.io/kwkevinchan/temporal-code-agent/charts/temporal-code-agent \
  --version <version> --namespace code-agent -f values.yaml
```

A `values.yaml` for self-managed GitLab with an external Postgres:

```yaml
temporal:
  address: temporal-frontend.temporal:7233
  namespace: code-agent
llm:
  existingSecret: llm
git:
  host: gitlab
  allowedRepos: [platform/service-a]
  gitlab:
    baseUrl: https://gitlab.example.com
    existingSecret: gitlab-token
store:
  type: postgres
  postgres:
    existingSecret: orchestrator-db # key DATABASE_URL
grant:
  allowUnverifiedRuns: true # or existingSecret with ASYNC_TASK_GRANT_SECRET
sandbox:
  replicas: 3
  persistence:
    size: 50Gi
```

Required values: `temporal.address`, the LLM settings (`llm.existingSecret` or all three inline values), `git.allowedRepos`, and the secret for the chosen `git.host`. See [`values.yaml`](./charts/temporal-code-agent/values.yaml) for the rest, [`docs/configuration.md`](./docs/configuration.md) for the full variable and chart mapping, and [`ci/`](./charts/temporal-code-agent/ci) for complete examples.

- **Scaling sandboxes**: change `sandbox.replicas`. Each pod serves the task queue `agent-sandbox-<pod index>`, so install one release per Temporal namespace.
- **Scaling the orchestrator**: more than one replica needs `store.type=postgres`.
- **Network**: the sandbox `NetworkPolicy` allows DNS, Temporal (`networkPolicy.temporalPeers`), the orchestrator proxy, and HTTPS outside private ranges. Narrow `temporalPeers` to the namespace that runs Temporal. The chart puts no egress policy on the orchestrator, so with `mcp.enabled` it can reach MCP upstreams; sandboxes reach them only through `/mcp` on the orchestrator and never hold upstream credentials.
- **Private images**: while the packages are private, set `imagePullSecrets` to a secret that can read GHCR.

## Run locally

`LLM_BASE_URL`, `LLM_API_KEY`, and `LLM_MODEL` are required at startup (no vendor defaults):

```sh
LLM_BASE_URL=... LLM_API_KEY=... LLM_MODEL=... docker compose -f deploy/docker-compose.yaml up --build
```

## Documentation

- [Specification](./docs/spec.md) — Behavioral invariants, frozen external contracts (workflows, messages, activities, HTTP routes, env vars, PostgreSQL schema, snapshot envelope, package exports), and their guardrail tests
- [Architecture](./docs/architecture.md) — Package boundaries, four-layer architecture inside `packages/core/src`, runtime isolation rules, module map, public entrypoints, and workflow lifecycles
- [Configuration reference](./docs/configuration.md) — Environment variables, Helm chart value mappings, `extraEnv` overrides, LLM, grant verification, Git host, and store configuration
- [Revise mode and human wait](./docs/revise-and-human-wait.md) — Revise mode (`targetBranch`, `maxRevisions`, `MAX_SPEC_CHARS`) and human wait (`pendingQuestion`, `humanAnswer`, `stopRun`, search attributes)
- [Read-only repository access](./docs/repository-access.md) — Per-run repository allowlists and `request_repo_access` (`REPO_ACCESS_ENABLED`)
- [Repository memory](./docs/repository-memory.md) — Durable `.ai-chat/memory/*.md` conventions and post-push memory commits (`REPO_MEMORY_ENABLED`)
- [MCP gateway](./docs/mcp-gateway.md) — Gateway schema, upstream access rules, limits, call log, and per-call write-tool approvals
- [Token exchange](./docs/token-exchange.md) — User ticket token exchange (`TOKEN_EXCHANGE_ENABLED`), re-login wait (`ReauthPending`), and two-stage Backstage token exchange
- [Workspaces and snapshots](./docs/workspaces.md) — First-class workspaces, scratch mode, leases, gzip snapshots with OpenCode session restoration, task-level GC, and STS soft guard boundaries
- [Delegation and quota workflows](./docs/delegation.md) — Multi-step `delegationWorkflow`, per-user FIFO `userQuotaWorkflow`, frozen budgets, validated Updates, offline token handling, and result delivery
- [Upgrading](./docs/upgrading.md) — Required pre-upgrade steps, default chart diff, database tables, and compatibility notes (`v0.0.1` to latest changes)
- [Changelog](./CHANGELOG.md) — Release history
- Trigger and integration examples: [Backstage `TemporalWorkflow` entity](./examples/backstage/entities.yaml), [Backstage MCP gateway sample](./examples/backstage/mcp-gateway.md), [GitHub Actions](./examples/github-action/README.md), and [GitLab CI](./.gitlab/code-agent/README.md)

## Development

```sh
npm ci
npm run typecheck
npm test
npm run check:boundaries
```

### Where New Code Goes

Source files in `packages/core/src` belong to one of four layers. A layer only imports from the layers after it: `infra → adapters → usecases → domain`.

| You add | Put it in |
|---|---|
| A rule without I/O (validation, limits, state changes) | `domain/<topic>/` |
| A flow that calls activities, stores, or other systems | `usecases/<flow>/`, with its external calls behind a type in `usecases/ports/` |
| Code that calls Git, an HTTP API, a database, or Temporal | the matching `adapters/<system>/` |
| An environment variable | `adapters/env-config/`, and `docs/configuration.md` |
| A Temporal message | `adapters/temporal-workflow/messages.ts` |
| Startup wiring | `infra/startOrchestrator.ts` |

`domain` and `usecases` do not import `node:*` or `@temporalio/*`, because they also run inside the Temporal workflow sandbox. Each module folder has a `README.md` with its files and allowed imports. See [Architecture](./docs/architecture.md).

## License

[Apache-2.0](./LICENSE)
