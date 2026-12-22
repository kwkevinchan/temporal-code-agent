# temporal-code-agent

Temporal-based coding agent worker split into an orchestrator (holds LLM credentials, git credentials, and grant verification) and isolated sandbox workers (no secrets, network-restricted, short-lived per-run proxy keys).

Documentation on `main` describes unreleased **v0.2.0** behavior. The latest released tag is [`v0.1.1`](https://github.com/kwkevinchan/temporal-code-agent/tree/v0.1.1), which uses `subagentType` instead of `role`. If you run `v0.1.x`, read the documentation at that tag.

## Try it

The shortest path is the [local quick start](./docs/quick-start.md) with `deploy/docker-compose.yaml`.

To install on a cluster, follow [Install on Kubernetes](./docs/install-kubernetes.md). The container images and Helm chart on GHCR are public.

If a run fails, see [Troubleshooting](./docs/troubleshooting.md).

## Documentation

Start at the [documentation index](./docs/README.md).

- [How it works](./docs/how-it-works.md) — run path from start to answer or pull request, plus a glossary
- [Local quick start](./docs/quick-start.md) — Docker Compose from a clean clone to a `researcher` answer
- [Install on Kubernetes](./docs/install-kubernetes.md) — Helm chart, search attributes, and the first cluster task
- [Troubleshooting](./docs/troubleshooting.md) — common local and cluster failures
- [Configuration reference](./docs/configuration.md) — environment variables and Helm values
- [Architecture](./docs/architecture.md) — package boundaries, layers, and workflow lifecycles
- [Changelog](./CHANGELOG.md) — release history

Trigger examples: [GitHub Actions](./examples/github-action/README.md), [GitLab CI](./.gitlab/code-agent/README.md), [Backstage entities](./examples/backstage/entities.yaml).

## Packages

| Package | Description |
|---|---|
| [`@temporal-code-agent/core`](./packages/core) | Orchestrator worker, LLM proxy, GitHost integrations (GitHub App / GitLab Token / SSH), pluggable `GrantVerifier` and `SandboxProvider` interfaces, and external store adapters (memory / PostgreSQL). Zero Backstage dependencies. |
| [`@temporal-code-agent/sandbox-sts`](./packages/sandbox-sts) | StatefulSet `SandboxProvider`, sandbox Temporal activities, workspace locking, verification runner, and `OpenCodeRunner`. |
| [`@temporal-code-agent/grant-backstage`](./packages/grant-backstage) | Optional `GrantVerifier` adapter for Backstage AI Chat v1 HMAC-SHA256 grants (standalone `node:crypto`, zero Backstage npm dependencies). |
| [`@temporal-code-agent/auth-keycloak`](./packages/auth-keycloak) | Keycloak OAuth 2.0 token exchange, refresh, and Backstage `keycloak-bearer` secondary exchange adapter. |

The npm packages are not published. Deploy the container images and the Helm chart (see [Install on Kubernetes](./docs/install-kubernetes.md)).

## Layout

- `packages/` — npm workspaces (`core`, `sandbox-sts`, `grant-backstage`, `auth-keycloak`)
- `docs/` — guides and references (start at [`docs/README.md`](./docs/README.md))
- `charts/temporal-code-agent/` — Helm chart for Kubernetes
- `deploy/docker-compose.yaml` — local Temporal, orchestrator, and sandbox
- `examples/` — Backstage entities, GitHub Actions, and a disposable sandbox PostgreSQL
- `.gitlab/code-agent/` — GitLab CI revise job
- `Dockerfile` — two targets: `orchestrator` (git, ssh) and `sandbox` (git, OpenCode)

## Development

```sh
npm ci
npm run typecheck
npm test
npm run check:boundaries
```

Source files in `packages/core/src` belong to one of four layers. A layer only imports from the layers after it: `infra → adapters → usecases → domain`. See [Architecture](./docs/architecture.md).

## License

[Apache-2.0](./LICENSE)
