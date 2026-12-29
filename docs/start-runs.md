# Start runs

A run starts only after grant verification. AI Chat starts `delegationWorkflow`. CI and the CLI start `codeAgentWorkflow` on task queue `code-agent`.

## Who can start a task

The orchestrator verifies a Backstage async-task grant when `ASYNC_TASK_GRANT_SECRET` is set. The secret is at least 32 characters. `ASYNC_TASK_GRANT_AUDIENCE` defaults to `code-agent-worker`. The grant action defaults to `temporal:start-workflow`. A delegation grant uses that action name.

- **No grant token.** The run is rejected (`grant: missing`) unless `ALLOW_UNVERIFIED_RUNS=true` (`grant.allowUnverifiedRuns`, default `false`).
- **Grant token supplied.** The verifier checks the signature, audience, action, expiry, and single-use `jti`. A grant that fails verification is rejected even when unverified runs are allowed.
- **No secret configured.** Every supplied grant is rejected. A run with no grant token is accepted only when `ALLOW_UNVERIFIED_RUNS=true`.

An unverified run has no user identity. `delegation.requestedBy` on the input is not trusted. Token-exchange upstreams refuse that run because it has no user.

AI Chat does not use this unverified path. It starts [`delegationWorkflow`](./delegation.md) with a verified grant and, when offline authorization is on, an encrypted user ticket. A `kind: workflow` step then calls `codeAgentWorkflow` through `invokeTarget`.

## How to start one

### AI Chat

Confirm a delegation plan in AI Chat. AI Chat starts `delegationWorkflow`. It does not start `codeAgentWorkflow` directly. See [Delegation and quota workflows](./delegation.md) and [Token exchange](./token-exchange.md).

### CI and the CLI

GitHub Actions, GitLab CI, and `temporal workflow start --type codeAgentWorkflow --task-queue code-agent` start `codeAgentWorkflow` directly. Pass one JSON object. Required fields are `role` (`researcher` or `coder`), `repo`, `baseBranch`, and `spec`, except a scratch workspace, which can omit `repo` and `baseBranch`. `workspaceKey` is optional: without it, the workflow derives one from its workflow ID.

Full commands are in the [local quick start](./quick-start.md) and in [Install on Kubernetes](./install-kubernetes.md#8-run-the-first-task). Those deployments set `grant.allowUnverifiedRuns: true` or provide `grant.existingSecret`. A missing grant fails the workflow immediately with `InvalidGrant`.

### Backstage `temporal:start-workflow`

Starting a task directly with `temporal:start-workflow` works only when `grant.allowUnverifiedRuns` is true. That run has no user identity. AI Chat uses delegation instead.

The catalog entity in [`examples/backstage/entities.yaml`](../examples/backstage/entities.yaml) registers `workflowType: codeAgentWorkflow` on task queue `code-agent`. The input fields for revise mode are in [Revise mode and human wait](./revise-and-human-wait.md#workflow-input).

## Settings

| Setting | Default | Reference |
|---|---|---|
| `ASYNC_TASK_GRANT_SECRET` | Unset | [Configuration reference](./configuration.md#environment-variables) |
| `ASYNC_TASK_GRANT_AUDIENCE` | `code-agent-worker` | [Configuration reference](./configuration.md#environment-variables) |
| `ALLOW_UNVERIFIED_RUNS` | `false` | [Configuration reference](./configuration.md#environment-variables) |

`grant.existingSecret` defaults to empty. `grant.allowUnverifiedRuns` defaults to `false`.

Back to the [documentation index](./README.md).
