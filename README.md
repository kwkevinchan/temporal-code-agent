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
- `deploy/` — `docker-compose.yaml` and hardened Kubernetes manifests (`deploy/k8s/`)
- `examples/` — optional examples:
  - `examples/sandbox-pg/` — isolated disposable PostgreSQL for repository test suites
  - `examples/backstage/` — Backstage `TemporalWorkflow` entity and agent skill definition
  - `examples/github-action/` — minimal GitHub Actions workflow dispatching `codeAgentWorkflow` on issue labels
- `Dockerfile` — single multi-stage image supporting both `WORKER_ROLE=orchestrator` and `WORKER_ROLE=sandbox`

## Required LLM Configuration

The orchestrator has no vendor defaults. All three environment variables are required at startup:

- `LLM_BASE_URL` — OpenAI-compatible upstream base URL (for example, `https://api.example.com/v1`)
- `LLM_API_KEY` — upstream API key (held only by the orchestrator)
- `LLM_MODEL` — target model identifier

If any of these variables is unset or blank, the orchestrator exits immediately naming the missing variable(s).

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
