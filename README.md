# temporal-code-agent

Temporal-based coding agent worker split into an orchestrator (holds LLM credentials, git credentials, and grant verification) and isolated sandbox workers (no secrets, network-restricted, short-lived per-run proxy keys).

## Packages

| Package | Description |
|---|---|
| [`@temporal-code-agent/core`](./packages/core) | Orchestrator worker, LLM proxy, GitHost integrations (GitHub App / GitLab Token / SSH), pluggable `GrantVerifier` and `SandboxProvider` interfaces, and external store adapters (memory / PostgreSQL). Zero Backstage dependencies. |
| [`@temporal-code-agent/sandbox-sts`](./packages/sandbox-sts) | StatefulSet `SandboxProvider`, sandbox Temporal activities, workspace locking, verification runner, and `OpenCodeRunner`. |
| [`@temporal-code-agent/grant-backstage`](./packages/grant-backstage) | Optional `GrantVerifier` adapter for `@kwkevinchan/backstage-plugin-ai-chat-common`. |

## Layout

- `packages/` — npm workspaces monorepo (`core`, `sandbox-sts`, `grant-backstage`)
- `charts/temporal-code-agent/` — Helm chart for Kubernetes
- `deploy/` — `docker-compose.yaml` for local runs
- `examples/` — optional examples:
  - `examples/sandbox-pg/` — isolated disposable PostgreSQL for repository test suites
  - `examples/backstage/` — Backstage `TemporalWorkflow` entity and agent skill definition
  - `examples/github-action/` — minimal GitHub Actions workflow dispatching `codeAgentWorkflow` on issue labels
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

Required values: `temporal.address`, the LLM settings (`llm.existingSecret` or all three inline values), `git.allowedRepos`, and the secret for the chosen `git.host`. See [`values.yaml`](./charts/temporal-code-agent/values.yaml) for the rest and [`ci/`](./charts/temporal-code-agent/ci) for complete examples.

- **Scaling sandboxes**: change `sandbox.replicas`. Each pod serves the task queue `agent-sandbox-<pod index>`, so install one release per Temporal namespace.
- **Scaling the orchestrator**: more than one replica needs `store.type=postgres`.
- **Network**: the sandbox `NetworkPolicy` allows DNS, Temporal (`networkPolicy.temporalPeers`), the orchestrator proxy, and HTTPS outside private ranges. Narrow `temporalPeers` to the namespace that runs Temporal.
- **Private images**: while the packages are private, set `imagePullSecrets` to a secret that can read GHCR.

## Run locally

```sh
LLM_BASE_URL=... LLM_API_KEY=... LLM_MODEL=... docker compose -f deploy/docker-compose.yaml up --build
```

## Required LLM Configuration

The orchestrator has no vendor defaults. All three environment variables are required at startup:

- `LLM_BASE_URL` — OpenAI-compatible upstream base URL (for example, `https://api.example.com/v1`)
- `LLM_API_KEY` — upstream API key (held only by the orchestrator)
- `LLM_MODEL` — target model identifier

If any of these variables is unset or blank, the orchestrator exits immediately naming the missing variable(s).

## Workflow input

`codeAgentWorkflow` takes:

- `subagentType`: `researcher` or `coder`
- `workspaceKey`, `repo` (`owner/name`), `baseBranch`, `spec`
- optional `verifyCommands`, `verifyCwd`, `maxVerifyAttempts` (default 3, max 10)
- optional `targetBranch`: existing `code-agent/*` branch to revise (coder checks that
  branch out and fast-forward pushes; does not open a new PR)
- optional `maxRevisions`: max code-agent commits on `targetBranch` not in `baseBranch`
  (default 3, max 10). At the cap the run ends without starting the agent.

A large `spec` (review comments, CI logs) is truncated to `MAX_SPEC_CHARS` in `readInput`.

## Grant Verification

Core depends only on the `GrantVerifier` interface in `@temporal-code-agent/core/grant`:

- **Custom verifier**: implement `GrantVerifier` and wrap it with `withReplayProtection(verifier, { allowWithoutGrant, jtiStore })`.
- **Backstage AI Chat adapter**: install `@temporal-code-agent/grant-backstage` and set `ASYNC_TASK_GRANT_SECRET` (at least 32 characters; optional `ASYNC_TASK_GRANT_AUDIENCE`).
- **Without Backstage**: `@temporal-code-agent/core` and `@temporal-code-agent/sandbox-sts` run without `@kwkevinchan/backstage-plugin-ai-chat-common`. Set `ALLOW_UNVERIFIED_RUNS=true` only when starting workflows directly on a trusted network.

## Git Host Configuration

Set `GIT_HOST` on the orchestrator (`github`, `gitlab`, or unset for SSH fallback) along with `GIT_ALLOWED_REPOS`:

- **GitHub App (`GIT_HOST=github`)**: `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_FILE`, optional `GITHUB_API_URL`.
- **GitLab Token (`GIT_HOST=gitlab`)**: `GITLAB_TOKEN_FILE`, optional `GITLAB_BASE_URL`. Mark CI/CD secret variables as **Protected** so unprotected `code-agent/*` branches cannot access them.
- **Blocked CI paths**: `.github/workflows/**`, `.gitlab-ci.yml`, and `.gitlab/**` are blocked by default before commit/push; append extra globs via `GIT_BLOCKED_PATHS`.

## Orchestrator Store

By default, run keys, consumed grant `jti` entries, and uploaded patches are stored in memory/local disk (`ORCHESTRATOR_STORE=memory`). For multi-replica or restart-safe deployments, set `ORCHESTRATOR_STORE=postgres` and `DATABASE_URL`.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run check:boundaries
```

## License

[Apache-2.0](./LICENSE)
