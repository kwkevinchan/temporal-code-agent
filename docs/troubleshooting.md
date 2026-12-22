# Troubleshooting

Symptom, cause, and fix for the failures people hit first. Back to the [documentation index](./README.md).

Documentation on `main` describes unreleased **v0.2.0**. The latest released tag is [`v0.1.1`](https://github.com/kwkevinchan/temporal-code-agent/tree/v0.1.1/docs).

## Every run is rejected after `docker compose up`

**Symptom.** `codeAgentWorkflow` fails immediately with `InvalidGrant` / `grant: missing` (and, if that is fixed, `repo not allowed`).

**Cause.** `deploy/docker-compose.yaml` sets `ALLOW_UNVERIFIED_RUNS` to `false` when the variable is unset. Grant verification then denies a run that has no `delegation.grant`. `GIT_ALLOWED_REPOS` defaults to empty, so the writable list is empty and every repository is rejected.

**Fix.** Export both values before Compose, and use the string `true` (the orchestrator compares with `=== 'true'`):

```sh
export ALLOW_UNVERIFIED_RUNS=true
export GIT_ALLOWED_REPOS=kwkevinchan/temporal-code-agent
docker compose -f deploy/docker-compose.yaml up --build
```

`GIT_ALLOWED_REPOS` must include the `repo` field you pass to the workflow (`owner/name`). See [Local quick start](./quick-start.md#required-environment-variables).

## Git clone fails for a public repository

**Symptom.** The run passes the grant check, then git fails while the orchestrator clones or bundles the repository. The remote looks like `git@github.com:<owner>/<repo>.git`.

**Cause.** Compose leaves `GIT_HOST` unset. Unset `GIT_HOST` selects the SSH host, which always clones `git@github.com:<owner>/<repo>.git`. GitHub SSH requires a key even for a public repository. When `GIT_SSH_KEY_FILE` is unset, Compose mounts `/dev/null` at `/run/secrets/git_ssh`.

**Fix.** Point `GIT_SSH_KEY_FILE` at a GitHub SSH private key and restart Compose:

```sh
export GIT_SSH_KEY_FILE="$HOME/.ssh/id_ed25519"
docker compose -f deploy/docker-compose.yaml up --build
```

The key must have no passphrase. On Linux, user id `1000` (the user in the container) must be able to read the file; if it cannot, SSH logs `Permission denied` for the key. The GitHub account for that key must be able to read the repository. Compose always clones GitHub over SSH when `GIT_HOST` is unset.

## Workflow retries indefinitely on human wait (Kubernetes)

**Symptom.** A `coder` run (or a write-approval / repo-access / re-login wait) never finishes. The Temporal UI shows a workflow task failing and retrying. The history mentions `UpsertSearchAttributes` or an unknown search attribute.

**Cause.** `upsertSearchAttributes` defaults to `true`. On wait, the workflow upserts `ApprovalPending` (`Bool`) and `ApprovalGroups` (`KeywordList`), and `ReauthPending` (`Bool`) when token exchange is enabled. A cluster Temporal namespace does not define those attributes unless you create them. An upsert of an unknown attribute fails the workflow task and retries forever. Local Compose already registers the attributes on `temporal server start-dev`.

**Fix.** Register the attributes **before** `helm install`, using the same namespace as `temporal.namespace`:

```sh
temporal operator search-attribute create \
  --namespace code-agent \
  --name ApprovalPending --type Bool \
  --name ApprovalGroups --type KeywordList
```

When `tokenExchange.enabled` is `true`, also create `ReauthPending` as `Bool`.

Or set `upsertSearchAttributes: false` in Helm values (renders `UPSERT_SEARCH_ATTRIBUTES=false`). See [Install on Kubernetes](./install-kubernetes.md#register-search-attributes) and [Upgrading](./upgrading.md#1-required-before-upgrading-register-temporal-search-attributes-or-disable-upserts).

## First task fails on `v0.1.1` with `main` examples

**Symptom.** A workflow started from this branch's examples fails input validation on a `v0.1.1` worker: missing `subagentType`, unknown field `role`, or a stringified / `aiChat*` envelope the new parser does not accept.

**Cause.** `main` is unreleased **v0.2.0**. It renamed `subagentType` to `role` (`researcher` or `coder`) and replaced `aiChat` / `aiChatGrant` / `aiChatTicket` with `delegation: { requestedBy?, approvedBy?, grant?, ticket? }`. `v0.1.1` still expects `subagentType`.

**Fix.** Use `role` only with `v0.2.0` / `main` workers. On `v0.1.1`, pass `subagentType` and follow the docs at [`v0.1.1`](https://github.com/kwkevinchan/temporal-code-agent/tree/v0.1.1/docs). Drain in-flight `v0.1.x` runs before you roll out `v0.2.0` workers; those histories cannot replay. See [Upgrading](./upgrading.md#v01x-unreleased-breaking-changes).

## Orchestrator exits with missing LLM settings

**Symptom.** The orchestrator container restarts. Logs show `Missing required LLM environment variable(s): LLM_BASE_URL, LLM_API_KEY, LLM_MODEL` (or a subset). Compose `restart: on-failure` keeps retrying.

**Cause.** `parseLlmConfig` requires `LLM_BASE_URL` and `LLM_MODEL`, plus either `LLM_API_KEY` or the `LLM_OAUTH_*` set. There are no vendor defaults. Compose passes `${LLM_BASE_URL:-}` (empty when unset). Helm requires `llm.existingSecret` or all of `llm.baseUrl`, `llm.apiKey`, and `llm.model`.

**Fix.** Export `LLM_BASE_URL`, `LLM_API_KEY`, and `LLM_MODEL` before `docker compose up`. On Kubernetes, create the `llm` Secret (or set the three inline values) and point `llm.existingSecret` at it. Do not set `LLM_API_KEY` and `LLM_OAUTH_*` together.

## Scaling beyond one orchestrator replica, or two releases in one namespace

**Symptom.** `helm install` / `helm template` fails with `orchestrator.replicas > 1 needs store.type=postgres`. Or two orchestrator pods disagree about run keys, grants, and patches after a restart. Or sandboxes from a second release steal `agent-sandbox-N` work.

**Cause.** `store.type` defaults to `memory`. That store lives in one process and is wiped on restart. The chart blocks `orchestrator.replicas > 1` unless `store.type` is `postgres`. Sandbox task queues are always `agent-sandbox-0` .. `agent-sandbox-<N-1>` in the Temporal namespace, so two releases in one namespace share those names.

**Fix.** For more than one orchestrator replica, set `store.type: postgres` and `store.postgres.existingSecret`. Install one Helm release per Temporal namespace. `SANDBOX_MAX_SHARDS` (via `orchestrator.extraEnv`) only changes how far discovery probes; it does not rename the queues.

## Environment variables without dedicated Helm values

**Symptom.** You need `REPO_MEMORY_MODEL`, `SANDBOX_MAX_SHARDS`, `MAX_PATCH_BYTES`, `HEARTBEAT_MS`, or `DELEGATION_MAX_CONCURRENT_PER_USER`, and those keys do not exist on [`values.yaml`](../charts/temporal-code-agent/values.yaml).

**Cause.** The chart maps a subset of settings to first-class values. The rest are marked `Not set by chart` in the [configuration table](./configuration.md#environment-variables).

**Fix.** Use `orchestrator.extraEnv` (and `sandbox.extraEnv` when the sandbox must see the variable). Each entry is a normal Kubernetes `env` item:

```yaml
orchestrator:
  extraEnv:
    - name: DELEGATION_MAX_CONCURRENT_PER_USER
      value: "4"
    - name: SANDBOX_MAX_SHARDS
      value: "64"
```

Do not add new keys under `llm`, `git`, or `grant` for those variables. See [Setting `Not set by chart` variables with `extraEnv`](./configuration.md#setting-not-set-by-chart-variables-with-extraenv) and [Install on Kubernetes](./install-kubernetes.md#5-pass-extra-environment-variables).

## See also

- [Documentation index](./README.md)
- [Local quick start](./quick-start.md)
- [Install on Kubernetes](./install-kubernetes.md)
- [Configuration reference](./configuration.md)
