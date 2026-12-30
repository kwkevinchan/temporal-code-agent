# Install on Kubernetes

This guide covers **v0.2.0+**. If you install **v0.1.x**, follow the documentation at that release tag ([`v0.1.1`](https://github.com/kwkevinchan/temporal-code-agent/tree/v0.1.1)). `v0.1.x` uses `subagentType` instead of `role`.

Back to the [documentation index](./README.md).

## Artifacts

The project ships as two container images and a Helm chart on GHCR. The artifacts are public; pull them without a GHCR login. The npm packages stay unpublished.

| Artifact | Location |
|---|---|
| Orchestrator image | `ghcr.io/kwkevinchan/temporal-code-agent/orchestrator:<version>` |
| Sandbox image | `ghcr.io/kwkevinchan/temporal-code-agent/sandbox:<version>` |
| Helm chart | `oci://ghcr.io/kwkevinchan/temporal-code-agent/charts/temporal-code-agent` |

Both images are built for `linux/amd64` and `linux/arm64` from a `v*` tag. An empty `image.*.tag` in values uses the chart `appVersion`. A local checkout of `main` keeps `appVersion: 0.0.0` until packaged by a release tag; set `image.orchestrator.tag` and `image.sandbox.tag` when installing from source, or install a published `0.2.x` chart.

## Prerequisites

- Kubernetes 1.28 or later (the sandbox shard comes from the `apps.kubernetes.io/pod-index` label)
- A reachable Temporal server. This chart does not install Temporal or Postgres.
- `helm` and `kubectl`
- The [`temporal` CLI](https://docs.temporal.io/cli) against that Temporal namespace

## 1. Prepare the Temporal namespace

The `temporal` commands on this page need a network path to the Temporal frontend. The `temporal` CLI uses `localhost:7233` when you set no address. If the frontend is only reachable inside the cluster, forward its port in a second terminal. Replace the service and namespace with yours:

```sh
kubectl -n temporal port-forward svc/temporal-frontend 7233:7233
```

If the Temporal namespace does not exist yet, create it. The examples use `code-agent`:

```sh
temporal operator namespace create --namespace code-agent
```

### Register search attributes

Register custom search attributes on the Temporal namespace **before** `helm install`. `upsertSearchAttributes` defaults to `true`. If a run enters human wait (or re-login wait) and the attribute is missing, Temporal rejects `UpsertSearchAttributes` and retries the workflow task indefinitely.

```sh
temporal operator search-attribute create \
  --namespace code-agent \
  --name ApprovalPending --type Bool \
  --name ApprovalGroups --type KeywordList
```

If you will set `tokenExchange.enabled: true`, also register `ReauthPending`:

```sh
temporal operator search-attribute create \
  --namespace code-agent \
  --name ReauthPending --type Bool
```

Use the same `--namespace` as `temporal.namespace` in values (`default` if you leave the chart default).

To skip upserts instead of registering attributes, set `upsertSearchAttributes: false` in values (renders `UPSERT_SEARCH_ATTRIBUTES=false` on the orchestrator). Local Compose already registers the three attributes on its Temporal dev server.

## 2. Create the namespace and secrets

```sh
kubectl create namespace code-agent

kubectl -n code-agent create secret generic llm \
  --from-literal=LLM_BASE_URL=https://llm.example.com/v1 \
  --from-literal=LLM_API_KEY=sk-example \
  --from-literal=LLM_MODEL=example/model

kubectl -n code-agent create secret generic sandbox-auth \
  --from-literal=SANDBOX_AUTH_SECRET="$(openssl rand -hex 32)"

kubectl -n code-agent create secret generic gitlab-token --from-file=token=./gitlab-token

kubectl -n code-agent create secret generic orchestrator-db \
  --from-literal=DATABASE_URL=postgres://orchestrator:secret@postgres.example:5432/orchestrator
```

Required secrets depend on `git.host`:

| `git.host` | Secret |
|---|---|
| `ssh` (chart default) | `git.ssh.existingSecret` holding the private key at key `id` |
| `github` | `git.github.existingSecret` holding the GitHub App PEM at key `private-key.pem`, plus `git.github.appId` |
| `gitlab` | `git.gitlab.existingSecret` holding the token at key `token` |

`store.type: postgres` also needs `store.postgres.existingSecret` with key `DATABASE_URL`.

## 3. Write `values.yaml`

Required values: `temporal.address`, LLM settings (`llm.existingSecret` **or** all of `llm.baseUrl`, `llm.apiKey`, `llm.model`), `git.allowedRepos` (at least one `owner/name`), the secret for the chosen `git.host`, and the sandbox secret (`sandbox.auth.existingSecret` **or** `sandbox.auth.secret`, 32 characters or more). `orchestrator.replicas` greater than `1` requires `store.type: postgres`.

Complete example for self-managed GitLab with external Postgres (this document's copy passes `helm template` against `charts/temporal-code-agent`):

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
    existingSecret: orchestrator-db
grant:
  allowUnverifiedRuns: true
sandbox:
  replicas: 3
  auth:
    existingSecret: sandbox-auth
  persistence:
    size: 50Gi
```

`grant.allowUnverifiedRuns: true` lets CI and the CLI start runs without `ASYNC_TASK_GRANT_SECRET`. For AI Chat, set `grant.existingSecret` to a Secret that holds `ASYNC_TASK_GRANT_SECRET` (and optional `ASYNC_TASK_GRANT_AUDIENCE`) and leave `allowUnverifiedRuns` `false`.

Further complete files live in [`charts/temporal-code-agent/ci/`](../charts/temporal-code-agent/ci). The full map of values to environment variables is in [Configuration reference](./configuration.md#helm-chart-values-mapping).

## 4. Install the chart

From a local checkout of this repository:

```sh
helm install code-agent ./charts/temporal-code-agent \
  --namespace code-agent -f values.yaml
```

From the public OCI chart:

```sh
helm install code-agent oci://ghcr.io/kwkevinchan/temporal-code-agent/charts/temporal-code-agent \
  --version 0.3.0 --namespace code-agent -f values.yaml
```

Check the notes printed by the chart. They include the orchestrator name, sandbox replica count, task queues `agent-sandbox-0` .. `agent-sandbox-<N-1>`, and a warning when neither a grant secret nor `allowUnverifiedRuns` is set.

## 5. Pass extra environment variables

The chart does not expose every orchestrator setting as a dedicated value. Add Kubernetes `env` entries with `orchestrator.extraEnv` (and `sandbox.extraEnv` when the sandbox must see the same variable). Do not invent chart keys that are absent from [`values.yaml`](../charts/temporal-code-agent/values.yaml).

```yaml
orchestrator:
  extraEnv:
    - name: DELEGATION_MAX_CONCURRENT_PER_USER
      value: "4"
    - name: SANDBOX_MAX_SHARDS
      value: "64"
```

See [Setting `Not set by chart` variables with `extraEnv`](./configuration.md#setting-not-set-by-chart-variables-with-extraenv).

## 6. Scale

- **Sandboxes**: set `sandbox.replicas`. Each pod serves `agent-sandbox-<pod index>`. Install **one release per Temporal namespace**. A second release in the same namespace collides on those queue names.
- **Orchestrator**: more than one replica needs `store.type: postgres`. The in-memory store (`store.type: memory`, the default) is local to one process and is lost on restart. The chart fails `helm template` / `helm install` when `orchestrator.replicas > 1` and the store is not `postgres`.

## 7. Network

The sandbox `NetworkPolicy` is on by default (`networkPolicy.enabled: true`). It allows DNS, the orchestrator on `:8080` (model proxy and sandbox tasks), and HTTPS outside private ranges. A sandbox has no connection to Temporal: the orchestrator polls the `agent-sandbox-<N>` queues for it.

The chart sets no egress policy on the orchestrator. With `mcp.enabled`, the orchestrator can reach MCP upstreams. Sandboxes reach those upstreams only through `/mcp` on the orchestrator and never hold upstream credentials.

## 8. Run the first task

Start a `researcher` run on the namespace you set in values (`code-agent` in the example). The CLI needs the same network path as in [step 1](#1-prepare-the-temporal-namespace). The worker type is `codeAgentWorkflow` on task queue `code-agent`.

```sh
temporal workflow start \
  --namespace code-agent \
  --task-queue code-agent \
  --type codeAgentWorkflow \
  --workflow-id first-researcher-1 \
  --input '{"role":"researcher","workspaceKey":"first","repo":"platform/service-a","baseBranch":"main","spec":"In one paragraph, what does this repository do?"}'
```

`repo` must match `git.allowedRepos`. Inspect the result:

```sh
temporal workflow show --namespace code-agent --workflow-id first-researcher-1
temporal workflow result --namespace code-agent --workflow-id first-researcher-1
```

A successful researcher result includes `summary` (the answer) and `usedTokens`. If the workflow fails immediately with `InvalidGrant` or `grant: missing`, set `grant.allowUnverifiedRuns: true` or provide `grant.existingSecret`. If it fails with `repo not allowed`, add the repository to `git.allowedRepos`.

## See also

- [Documentation index](./README.md)
- [Local quick start](./quick-start.md)
- [Troubleshooting](./troubleshooting.md)
- [Configuration reference](./configuration.md)
- [Upgrading](./upgrading.md)
