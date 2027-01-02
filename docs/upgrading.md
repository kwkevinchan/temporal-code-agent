# Upgrading

## v0.3.1 to v0.4.0

No breaking changes. In-flight `delegationWorkflow` and `codeAgentWorkflow` runs continue after upgrade.

1. **Upgrade orchestrator, sandbox, and Helm chart together**:
   - Roll out `0.4.0` images and chart together so `orchestrator` and `sandbox` share the updated `publishPr` child-workflow execution, workspace snapshot cleanup after push, and sandbox Git command guidance.
2. **Optional opaque refresh-token revocation**:
   - `delegationWorkflow` now revokes only confirmed offline tokens (`typ: "Offline"`) by default so shared-client online sign-ins are not signed out. If your identity provider issues opaque offline refresh tokens with no readable `typ`, set `tokenExchange.revokeOpaque: true` (`TOKEN_EXCHANGE_REVOKE_OPAQUE=true`).

```sh
helm upgrade code-agent oci://ghcr.io/kwkevinchan/temporal-code-agent/charts/temporal-code-agent \
  --version 0.4.0 --namespace code-agent -f values.yaml
```

## v0.3.0 to v0.3.1 (Breaking Changes)

A sandbox no longer connects to Temporal directly. The orchestrator polls the `agent-sandbox-<shard>` queues and serves tasks to sandboxes over HTTP on port `8080`. Workflow and activity definitions do not change, so in-flight runs continue after upgrade.

1. **Upgrade orchestrator, sandbox, and Helm chart together**:
   - Update both container images and the chart to `0.3.1` in the same rollout so the orchestrator exposes `POST /sandbox/<shard>/{poll,heartbeat,result}` when `0.3.1` sandboxes start.
2. **Set `SANDBOX_AUTH_SECRET` (required, 32 characters or more)**:
   - **Helm**: set `sandbox.auth.existingSecret` (pointing to a Secret with key `SANDBOX_AUTH_SECRET`) or `sandbox.auth.secret`. The chart fails template rendering if neither is set.
   - **Docker Compose / non-Helm**: run the sandbox image once as an init step with `WORKER_ROLE=sandbox-token`, `SANDBOX_AUTH_SECRET`, `SANDBOX_SHARD`, and `SANDBOX_AUTH_TOKEN_FILE`, then pass `SANDBOX_AUTH_TOKEN_FILE` and `ORCHESTRATOR_URL` to the sandbox container. See [`deploy/docker-compose.yaml`](../deploy/docker-compose.yaml).
3. **Remove deleted Helm NetworkPolicy keys**:
   - Remove `networkPolicy.temporalPeers` and `networkPolicy.temporalPort` from your `values.yaml` if present. Sandboxes ignore `TEMPORAL_ADDRESS` and `TEMPORAL_NAMESPACE`.
4. **Check sandbox resource limits**:
   - The chart now sets default limits on each sandbox pod (`cpu: "2"`, `memory: 4Gi`). If your `sandbox.resources.requests` are higher, raise `sandbox.resources.limits` as well so Kubernetes accepts the pod.
5. **Check workspace repository access**:
   - Resuming a workspace now checks the repository against the readable list even when `REPO_ACCESS_ENABLED=false`. Workspaces for repositories removed from that list fail with `workspace_repo_denied`.

```sh
helm upgrade code-agent oci://ghcr.io/kwkevinchan/temporal-code-agent/charts/temporal-code-agent \
  --version 0.3.1 --namespace code-agent -f values.yaml
```

## v0.1.x to v0.2.0 (Breaking Changes)

> **Drain in-flight workflows before upgrading.** This release changes the `codeAgentWorkflow` input contract and replaces human-wait signals with validated Temporal Updates without backward replay patches. Existing `v0.1.x` runs cannot replay on the new worker code and must finish before deploying.

1. **Update workflow callers (`role` and `delegation`)**:
   - Rename `subagentType` to `role` (`"researcher"` or `"coder"`), including in GitHub Actions / GitLab CI revise triggers and custom dispatchers.
   - Pass a single JSON object input (stringified JSON arguments are no longer accepted) and replace `aiChat` / `aiChatGrant` / `aiChatTicket` with `delegation: { requestedBy?, approvedBy?, grant?, ticket? }`.
   - AI Chat no longer starts this agent directly. Upgrade `@kwkevinchan/backstage-plugin-ai-chat-backend` to `0.5.0` or later together with this release. AI Chat then uses delegation: it starts `delegationWorkflow`, and a `kind: workflow` step calls `codeAgentWorkflow`. Replacing `aiChat*` with `delegation` on a direct `codeAgentWorkflow` start is the input shape for callers that still start that workflow themselves.
2. **Switch Backstage controls from signals to Updates**:
   - In Backstage `app-config.yaml`, move `humanAnswer`, `stopRun`, and (if token exchange is enabled) `reauth` from `temporal.control.allowedSignals` to `temporal.control.allowedUpdates`.
   - Update your `TemporalWorkflow` catalog entity to match [`examples/backstage/entities.yaml`](../examples/backstage/entities.yaml) (`spec.messages.updates`, `spec.approval.*.kind: update`, and optional `spec.contract`).
   - `spec.contract` needs `@kwkevinchan/backstage-plugin-temporal-backend` `0.5.0` or later. Version `0.4.0` rejects an entity that has this field. Upgrade the plugin first, or remove `spec.contract` from the entity.
3. **Install `@temporal-code-agent/auth-keycloak` when `TOKEN_EXCHANGE_ENABLED=true`**:
   - Keycloak OAuth2 and Backstage `keycloak-bearer` exchange moved out of `@temporal-code-agent/core` into `@temporal-code-agent/auth-keycloak` (loaded automatically by `entrypoint.mjs` and included in the container image).
4. **PostgreSQL schema (`ORCHESTRATOR_STORE=postgres`)**:
   - On orchestrator startup, PostgreSQL automatically creates the 9th table `orchestrator_workspaces` (idempotently via `CREATE TABLE IF NOT EXISTS`) to store first-class workspace records, leases, and snapshot metadata.
5. **Check the shell commands of `coder` runs**:
   - In `v0.1.x`, a `coder` run could use every `bash` command. Now `bash` is denied by default, and only an allowlist of common development commands runs: local `git` commands (not `commit` or `push`), `npm`, `yarn`, `pnpm`, `node`, `go`, `cargo`, `python`, `pytest`, `make`, and common file tools.
   - To allow other commands, set `SANDBOX_BASH_EXTRA_ALLOW` on the sandbox to a comma-separated list of patterns, for example `mvn *,./gradlew *`. In the Helm chart, use `sandbox.extraEnv`. The deny rules still win, for example for `curl`, `ssh`, and paths that contain `../`. See [Workspaces](./workspaces.md#sts-soft-guard-not-hard-isolation).
   - Verify commands do not use this allowlist.
6. **Check custom sandbox images and verify commands**:
   - Verify commands now run with `sh -c`, not `sh -lc`, so they do not read `/etc/profile` or `~/.profile`. If your image sets `PATH` in one of these files, set it with `ENV PATH=...` in the Dockerfile.
   - Other variables, for example `JAVA_HOME`, do not reach the commands, even when the image sets them with `ENV`. Set them in the verify command. See [Verify changes](./verify-changes.md).

## v0.0.1 → v0.1.0

### 1. Required before upgrading: register Temporal search attributes (or disable upserts)

Unlike the optional features below, **human wait ([Revise mode and human wait](./revise-and-human-wait.md#human-wait)) has no feature switch** and is active for all new `v0.1.0` runs, and `upsertSearchAttributes` (`UPSERT_SEARCH_ATTRIBUTES`) defaults to **`true`**.

Before rolling out `v0.1.0` workers, do **one** of the following:

- **Option A (recommended) — register the custom search attributes on your Temporal namespace**:
  ```sh
  temporal operator search-attribute create \
    --namespace <your-temporal-namespace> \
    --name ApprovalPending --type Bool \
    --name ApprovalGroups --type KeywordList
  ```
  If you plan to enable [token exchange](./token-exchange.md) (`tokenExchange.enabled: true`), also register `ReauthPending`:
  ```sh
  temporal operator search-attribute create \
    --namespace <your-temporal-namespace> \
    --name ReauthPending --type Bool
  ```
- **Option B — turn off search attribute upserts**:
  Set `upsertSearchAttributes: false` in your Helm `values.yaml` (or `UPSERT_SEARCH_ATTRIBUTES=false` on the orchestrator).

**Why this is required**: if neither step is taken, as soon as a new `v0.1.0` run enters a wait (`verify_failed`, `revision_limit`, `.code-agent/question.md`, MCP write approval, or repository access approval), Temporal rejects the `UpsertSearchAttributes` command for the unknown attribute and retries the workflow task indefinitely.

**Behavioral change for stuck `coder` runs**: in `v0.0.1`, a `coder` run whose verification attempts were exhausted finished immediately. In `v0.1.0`, a stuck `coder` run (exhausted `maxVerifyAttempts`, `maxRevisions` cap reached on `targetBranch`, or `.code-agent/question.md` written) **waits in Temporal for `humanAnswerTimeoutHours` (default 12 hours)** for a `humanAnswer` or `stopRun` signal. During the wait, its run key is revoked while its sandbox handle stays reserved.

### 2. Optional `v0.1.0` features default to off (`helm template` comparison)

All other new `v0.1.0` capabilities are disabled by default in [`values.yaml`](../charts/temporal-code-agent/values.yaml):

| Helm value | Default | Feature |
|---|---|---|
| `git.writableRepos` | `[]` | Extra writable repositories (`GIT_WRITABLE_REPOS`, omitted when empty) |
| `git.readableRepos` | `[]` | Extra read-only repositories (`GIT_READABLE_REPOS`, omitted when empty) |
| `repoAccess.enabled` | `false` | [Cross-repository read-only access](./repository-access.md) (`REPO_ACCESS_ENABLED`) |
| `repoMemory.enabled` | `false` | [Repository memory proposals](./repository-memory.md) (`REPO_MEMORY_ENABLED`) |
| `mcp.enabled` | `false` | [MCP gateway](./mcp-gateway.md) (`MCP_UPSTREAMS_FILE` and `<fullname>-orchestrator-mcp` ConfigMap) |
| `tokenExchange.enabled` | `false` | [User token exchange](./token-exchange.md) (`TOKEN_EXCHANGE_ENABLED`) |

**Rendered manifest diff (`helm template`)**: comparing `helm template --kube-version 1.30.0` between the `v0.0.1` chart source and `v0.1.0` (`main`) using identical `v0.0.1` input values (`ssh` + `memory`, `github`, and `gitlab` + `postgres`) produces **zero manifest differences**—no extra `ConfigMap`, `Volume`, `VolumeMount`, or `env` entry is rendered on either `orchestrator` or `sandbox` unless you opt in to a new value (or set `upsertSearchAttributes: false`, which adds `UPSERT_SEARCH_ATTRIBUTES="false"` on `orchestrator`). When installing the packaged `0.1.0` OCI chart, only the release-stamped version labels (`app.kubernetes.io/version: "0.1.0"`, `helm.sh/chart: temporal-code-agent-0.1.0`) and default container image tags (`:0.1.0` when `image.*.tag` is left empty) change from `0.0.1` to `0.1.0`.

### 3. PostgreSQL schema changes (`ORCHESTRATOR_STORE=postgres`)

When `store.type: postgres` (`ORCHESTRATOR_STORE=postgres`) is used:

- **5 new tables** are added:
  - `orchestrator_mcp_runs`
  - `orchestrator_mcp_calls`
  - `orchestrator_runs`
  - `orchestrator_repo_grants`
  - `orchestrator_bundle_downloads`
- All 5 tables (and their indexes) are created automatically and idempotently on orchestrator startup via `CREATE TABLE IF NOT EXISTS` under a PostgreSQL advisory lock (`packages/core/src/adapters/store-postgres/schema.ts`). No manual migration script is needed, provided the database role retains `CREATE` permission on the target schema (the same permission `v0.0.1` required on initial startup).
- **Existing `v0.0.1` tables are unchanged**: `orchestrator_run_keys`, `orchestrator_patches`, and `orchestrator_used_jtis` have identical schemas in `v0.0.1` and `v0.1.0`.

### 4. In-flight `v0.0.1` workflow runs

Every new execution branch in `codeAgentWorkflow` is guarded by Temporal `patched()` replay markers (`ask-human-wait`, `token-exchange-ticket`, `mcp-write-approval`, `repo-access`, and `repo-memory`).

You can upgrade the orchestrator and sandbox workers in place without draining or terminating running `v0.0.1` workflows: runs started on `v0.0.1` replay deterministically along the `v0.0.1` code path and finish normally.

### 5. Backstage signal allowlist and entity updates

If you integrate with Backstage (`@kwkevinchan/backstage-plugin-temporal`):

1. **Allow `humanAnswer` and `stopRun` signals**: if `temporal.control.allowedSignals` is set in Backstage `app-config.yaml`, add `humanAnswer` and `stopRun` so users can reply to or stop waiting runs.
2. **Update the `TemporalWorkflow` Catalog entity**: add `spec.messages.signals` (`humanAnswer`, `stopRun`) and `spec.approval` (`searchAttribute: ApprovalPending`, `summaryQuery: pendingQuestion`) as shown in [`examples/backstage/entities.yaml`](../examples/backstage/entities.yaml). Optionally set `temporal.searchAttributes.approvers: ApprovalGroups` in `app-config.yaml` for the **Awaiting my approval** filter.
3. **If enabling token exchange (`tokenExchange.enabled: true`)**: also register the `ReauthPending` (`Bool`) search attribute in Temporal and add `reauth` to `temporal.control.allowedSignals` (see [Token exchange](./token-exchange.md)).

### 6. `GIT_ALLOWED_REPOS` compatibility

`GIT_ALLOWED_REPOS` (Helm: `git.allowedRepos`) remains fully supported and keeps its `v0.0.1` meaning:

- The writable repository list is `GIT_WRITABLE_REPOS` union `GIT_ALLOWED_REPOS`, so `GIT_ALLOWED_REPOS` stays an alias of the writable list.
- When `GIT_WRITABLE_REPOS` and `GIT_READABLE_REPOS` are unset, both the writable and readable lists equal `GIT_ALLOWED_REPOS`.
- In the Helm chart, `git.allowedRepos` must still contain at least one `owner/name` entry.

### 7. Updating the Helm chart and container images

Release tag `v0.1.0` publishes OCI chart version **`0.1.0`** and multi-architecture container images tagged **`0.1.0`** (note that image and chart tags do **not** have a leading `v`):

- `ghcr.io/kwkevinchan/temporal-code-agent/orchestrator:0.1.0`
- `ghcr.io/kwkevinchan/temporal-code-agent/sandbox:0.1.0`
- `oci://ghcr.io/kwkevinchan/temporal-code-agent/charts/temporal-code-agent` (`--version 0.1.0`)

Upgrade an existing Helm release (after completing Step 1 above):

```sh
helm upgrade code-agent oci://ghcr.io/kwkevinchan/temporal-code-agent/charts/temporal-code-agent \
  --version 0.1.0 --namespace code-agent -f values.yaml
```

- If `image.orchestrator.tag` and `image.sandbox.tag` are left empty (`""`, the default in `values.yaml`), upgrading the chart to `0.1.0` automatically updates both containers to `:0.1.0` (`appVersion`).
- If you pinned `image.orchestrator.tag: "0.0.1"` or `image.sandbox.tag: "0.0.1"` in `values.yaml` (or deploy with custom Kubernetes manifests), update **both** `orchestrator` and `sandbox` image tags to `0.1.0` together so activity contracts match.

Back to the [documentation index](./README.md).
