# Documentation

Guides for running and extending `temporal-code-agent`.

Documentation on `main` describes unreleased **v0.2.0** behavior (`role` on workflow input, structured `delegation` envelope, Temporal Updates). The latest released tag is [`v0.1.1`](https://github.com/kwkevinchan/temporal-code-agent/tree/v0.1.1/docs), which uses `subagentType`. If you run `v0.1.x`, read the documentation at that tag.

## Recommended reading order

1. [How it works](./how-it-works.md) — what a run does, and the words this project uses
2. [Local quick start](./quick-start.md) — start Compose and finish a `researcher` task
3. [Install on Kubernetes](./install-kubernetes.md) — Helm chart and the first cluster task
4. [Troubleshooting](./troubleshooting.md) — the failures most people hit first
5. Then the operator, integrator, or contributor pages below

## First-time users

- [How it works](./how-it-works.md)
- [Local quick start](./quick-start.md)
- [Troubleshooting](./troubleshooting.md)

## Operators

- [Install on Kubernetes](./install-kubernetes.md)
- [Configuration reference](./configuration.md)
- [Connect a model](./connect-a-model.md)
- [Connect a Git host](./connect-a-git-host.md)
- [Storage and scaling](./storage-and-scaling.md)
- [Upgrading](./upgrading.md)
- [Troubleshooting](./troubleshooting.md)
- [MCP gateway](./mcp-gateway.md)
- [Token exchange](./token-exchange.md)
- [Read-only repository access](./repository-access.md)
- [Repository memory](./repository-memory.md)

## Integrators

- [Delegation and quota workflows](./delegation.md) — AI Chat starts `delegationWorkflow`; a `kind: workflow` step then calls `codeAgentWorkflow`
- [Start runs](./start-runs.md)
- [Verify changes](./verify-changes.md)
- [Revise mode and human wait](./revise-and-human-wait.md)
- [Workspaces and snapshots](./workspaces.md)
- Trigger examples: [GitHub Actions](../examples/github-action/README.md), [GitLab CI](../.gitlab/code-agent/README.md), [Backstage entities](../examples/backstage/entities.yaml), [Backstage MCP gateway sample](../examples/backstage/mcp-gateway.md)

## Contributors

- [Architecture](./architecture.md)
- [Behavioral and contract specification](./spec.md)
- Where new code goes: the section of that name in [Architecture](./architecture.md)
- Root [README](../README.md#development) for `npm` checks

## All pages

Every Markdown page in `docs/` is listed here:

| Page | Audience |
|---|---|
| [How it works](./how-it-works.md) | First-time users |
| [Local quick start](./quick-start.md) | First-time users |
| [Install on Kubernetes](./install-kubernetes.md) | Operators |
| [Troubleshooting](./troubleshooting.md) | Operators |
| [Configuration reference](./configuration.md) | Operators |
| [Connect a model](./connect-a-model.md) | Operators |
| [Connect a Git host](./connect-a-git-host.md) | Operators |
| [Storage and scaling](./storage-and-scaling.md) | Operators |
| [Start runs](./start-runs.md) | Integrators |
| [Verify changes](./verify-changes.md) | Integrators |
| [Revise mode and human wait](./revise-and-human-wait.md) | Integrators |
| [Read-only repository access](./repository-access.md) | Operators |
| [Repository memory](./repository-memory.md) | Operators |
| [MCP gateway](./mcp-gateway.md) | Operators |
| [Token exchange](./token-exchange.md) | Operators |
| [Workspaces and snapshots](./workspaces.md) | Integrators |
| [Delegation and quota workflows](./delegation.md) | Integrators |
| [Upgrading](./upgrading.md) | Operators |
| [Architecture](./architecture.md) | Contributors |
| [Behavioral and contract specification](./spec.md) | Contributors |
