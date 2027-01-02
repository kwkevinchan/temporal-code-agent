# Configuration Reference

This page lists all environment variables defined by `temporal-code-agent`, their Helm chart mappings, `extraEnv` override examples, and component configuration notes.

## Environment Variables

Scope and conventions:

- Only variables defined by `temporal-code-agent` are listed. System passthrough variables (`PATH`, `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`) are omitted.
- Static MCP upstream bearer tokens use user-chosen variable names (`upstreams[].auth.tokenEnv`) and are shown as `<MCP_STATIC_TOKEN_ENV>`.
- Compile-time limits such as `MAX_SPEC_CHARS` (`32000`) are code constants rather than environment variables; see [Revise mode and human wait](./revise-and-human-wait.md).
- The **Helm chart** column uses one of three forms:
  - A value path in [`values.yaml`](../charts/temporal-code-agent/values.yaml) (for example `tokenExchange.enabled`)
  - `Set by chart (do not override)` — computed automatically by the chart templates from release metadata, volume mounts, or pod fields
  - `Not set by chart` — intended for non-chart deployments, or configured via `orchestrator.extraEnv` / `sandbox.extraEnv` when needed
- The **Feature page** column links to the guide that explains the variable, or `—` when no feature page documents it.

| Variable | Component | Default | Helm chart | Description | Since | Feature page |
|---|---|---|---|---|---|---|
| `WORKER_ROLE` | `orchestrator`, `sandbox` | Required (`orchestrator` or `sandbox` baked into images) | Set by chart (do not override) | Selects which worker role `entrypoint.mjs` starts (`orchestrator` or `sandbox`). | `v0.0.1` | — |
| `WORKFLOWS_PATH` | `orchestrator` | Unset (`entrypoint.mjs` defaults to `@temporal-code-agent/sandbox-sts/workflows`) | Not set by chart | Filesystem path to the compiled Temporal workflows module bundled by the orchestrator worker. | `v0.0.1` | — |
| `TEMPORAL_ADDRESS` | `orchestrator` | `localhost:7233` | `temporal.address` | Temporal frontend gRPC `host:port` address (required by the Helm chart). | `v0.0.1` | — |
| `TEMPORAL_NAMESPACE` | `orchestrator` | `default` | `temporal.namespace` | Temporal namespace of the orchestrator worker and of the sandbox task queues it polls. | `v0.0.1` | — |
| `LLM_BASE_URL` | `orchestrator` | Required (none) | `llm.existingSecret`, `llm.baseUrl` | OpenAI-compatible upstream LLM API base URL (for example `https://llm.example.com/v1`). | `v0.0.1` | [Connect a model](./connect-a-model.md) |
| `LLM_API_KEY` | `orchestrator` | Required when not using `LLM_OAUTH_*` | `llm.existingSecret`, `llm.apiKey` | Static upstream LLM API key (mutually exclusive with `LLM_OAUTH_*`), held only by the orchestrator and never exposed to sandboxes. | `v0.0.1` | [Connect a model](./connect-a-model.md) |
| `LLM_MODEL` | `orchestrator` | Required (none) | `llm.existingSecret`, `llm.model` | Upstream model identifier enforced by the orchestrator LLM proxy on `/v1/chat/completions`. | `v0.0.1` | [Connect a model](./connect-a-model.md) |
| `LLM_OAUTH_TOKEN_URL` | `orchestrator` | Required when using `LLM_OAUTH_*` | `llm.existingSecret`, `llm.oauth.tokenUrl` | OAuth 2.0 token endpoint URL used to obtain Bearer tokens via `client_credentials` (mutually exclusive with `LLM_API_KEY`). | `v0.1.1` | [Connect a model](./connect-a-model.md) |
| `LLM_OAUTH_CLIENT_ID` | `orchestrator` | Required when using `LLM_OAUTH_*` | `llm.existingSecret`, `llm.oauth.clientId` | OAuth 2.0 client identifier for the upstream LLM `client_credentials` grant. | `v0.1.1` | [Connect a model](./connect-a-model.md) |
| `LLM_OAUTH_CLIENT_SECRET` | `orchestrator` | Required when using `LLM_OAUTH_*` | `llm.existingSecret`, `llm.oauth.existingSecret`, `llm.oauth.clientSecret`, `llm.oauth.clientSecretKey` | OAuth 2.0 client secret for the upstream LLM `client_credentials` grant, held only by the orchestrator and never exposed to sandboxes. | `v0.1.1` | [Connect a model](./connect-a-model.md) |
| `LLM_OAUTH_SCOPE` | `orchestrator` | Unset | `llm.existingSecret`, `llm.oauth.scope` | Optional OAuth 2.0 `scope` parameter sent on the upstream LLM `client_credentials` token request. | `v0.1.1` | [Connect a model](./connect-a-model.md) |
| `LLM_OAUTH_AUDIENCE` | `orchestrator` | Unset | `llm.existingSecret`, `llm.oauth.audience` | Optional OAuth 2.0 `audience` parameter sent on the upstream LLM `client_credentials` token request. | `v0.1.1` | [Connect a model](./connect-a-model.md) |
| `LLM_OAUTH_REFRESH_SKEW_SECONDS` | `orchestrator` | `60` | `llm.existingSecret`, `llm.oauth.refreshSkewSeconds` | Non-negative integer seconds before token expiry to proactively refresh the cached LLM Bearer token (clamped to half the token TTL for short-lived tokens). | `v0.1.1` | [Connect a model](./connect-a-model.md) |
| `LLM_PUBLIC_URL` | `orchestrator` | `http://orchestrator:8080/v1` | Set by chart (do not override) | Sandbox-facing base URL for the orchestrator `/v1` proxy; also used to derive `/bundle` URLs and default `MCP_PUBLIC_URL`. | `v0.0.1` | — |
| `PROXY_PORT` | `orchestrator` | `8080` | Not set by chart | TCP port on which the orchestrator listens for `/health`, `/v1` (`*/chat/completions`), `/mcp`, `/delegation/steps`, `/repos`, `/bundle`, `/workspaces`, and `/patches` (keep `8080` in chart deployments to match the orchestrator `Service` and the sandbox `NetworkPolicy` egress rule targeting orchestrator `:8080`). | `v0.0.1` | — |
| `ORCHESTRATOR_DIR` | `orchestrator` | `/tmp/orchestrator` | Not set by chart | Local scratch directory on the orchestrator for bare git mirrors, SSH `known_hosts`, and disk-backed patches when `ORCHESTRATOR_STORE=memory`. | `v0.0.1` | — |
| `ORCHESTRATOR_STORE` | `orchestrator` | `memory` | `store.type` | Orchestrator state backend (`memory` for single-replica ephemeral state, or `postgres` for multi-replica and restart-safe state). | `v0.0.1` | [Storage and scaling](./storage-and-scaling.md) |
| `DATABASE_URL` | `orchestrator` | Required when `ORCHESTRATOR_STORE=postgres` | `store.postgres.existingSecret`, `store.postgres.key` | PostgreSQL connection string used when `ORCHESTRATOR_STORE=postgres`. | `v0.0.1` | [Storage and scaling](./storage-and-scaling.md) |
| `MAX_PATCH_BYTES` | `orchestrator`, `sandbox` | `20971520` (20 MiB) | Not set by chart | Maximum git patch size in bytes accepted when creating and uploading a patch to `POST /patches` (set identically on both components if overridden). | `v0.0.1` | [Workspaces and snapshots](./workspaces.md) |
| `GIT_HOST` | `orchestrator` | `""` (SSH fallback) | `git.host` | Git provider integration (`github`, `gitlab`, or unset/empty for SSH push without automatic PR/MR creation). | `v0.0.1` | [Connect a Git host](./connect-a-git-host.md) |
| `GIT_ALLOWED_REPOS` | `orchestrator` | `""` (empty list) | `git.allowedRepos` | Comma-separated writable repository allowlist supporting exact paths (`owner/name`, `corp/sub/repo`), single-level wildcards (`owner/*`), and recursive group wildcards (`group/**`); unioned with `GIT_WRITABLE_REPOS`. | `v0.0.1` | [Connect a Git host](./connect-a-git-host.md) |
| `GIT_WRITABLE_REPOS` | `orchestrator` | `""` (empty list) | `git.writableRepos` | Additional comma-separated writable repositories or wildcard patterns (`owner/*`, `group/**`) that the orchestrator may both read and push (`GIT_ALLOWED_REPOS` remains an alias unioned into this list). | `v0.1.0` | [Connect a Git host](./connect-a-git-host.md) |
| `GIT_READABLE_REPOS` | `orchestrator` | `""` (empty list) | `git.readableRepos` | Additional comma-separated read-only repositories or wildcard patterns (`owner/*`, `group/**`) that the orchestrator may read and bundle without allowing pushes; unioned with the writable list. | `v0.1.0` | [Connect a Git host](./connect-a-git-host.md) |
| `GIT_BLOCKED_PATHS` | `orchestrator` | `""` (built-in CI globs apply) | `git.blockedPaths` | Comma-separated extra path globs blocked from modification in agent commits on top of the built-in CI workflow paths. | `v0.0.1` | [Connect a Git host](./connect-a-git-host.md) |
| `WORKFLOW_UI_BASE_URL` | `orchestrator` | Unset | Not set by chart | Base URL of a workflow web UI. The `{{workflowUrl}}` placeholder of a pull request description is this URL followed by `/<workflowId>`; without it the placeholder is the workflow id. | `v0.3.0` | [Connect a Git host](./connect-a-git-host.md#pull-request-title-and-description) |
| `PR_TITLE_PROMPT` | `sandbox` | Unset | Not set by chart | Instruction for the title the coder writes. It replaces the default one, which asks to follow the conventions of the repository. | `v0.3.0` | [Connect a Git host](./connect-a-git-host.md#pull-request-title-and-description) |
| `PR_TITLE_FORMAT` | `sandbox` | Unset | Not set by chart | Title format the coder follows, for example `<type>: <subject>`. | `v0.3.0` | [Connect a Git host](./connect-a-git-host.md#pull-request-title-and-description) |
| `PR_DESCRIPTION_TEMPLATE_FILE` | `sandbox` | Unset | Not set by chart | Path of a description template file, such as a mounted ConfigMap key. Used when neither the run nor the repository has a template; wins over `PR_DESCRIPTION_TEMPLATE`. | `v0.3.0` | [Connect a Git host](./connect-a-git-host.md#pull-request-title-and-description) |
| `PR_DESCRIPTION_TEMPLATE` | `sandbox` | Unset | Not set by chart | Inline description template. Used when neither the run nor the repository has a template. | `v0.3.0` | [Connect a Git host](./connect-a-git-host.md#pull-request-title-and-description) |
| `GIT_SSH_KEY_FILE` | `orchestrator` | Unset (ambient `ssh` config) | Set by chart (do not override) | Path to the SSH private key file when `GIT_HOST` is unset (the chart mounts `git.ssh.existingSecret` / `git.ssh.key` and copies it to `/tmp/id`). | `v0.0.1` | [Connect a Git host](./connect-a-git-host.md) |
| `GITHUB_APP_ID` | `orchestrator` | Required when `GIT_HOST=github` | `git.github.appId` | GitHub App numeric ID used to mint installation access tokens when `GIT_HOST=github`. | `v0.0.1` | [Connect a Git host](./connect-a-git-host.md) |
| `GITHUB_APP_PRIVATE_KEY_FILE` | `orchestrator` | Required when `GIT_HOST=github` | Set by chart (do not override) | Path to the GitHub App PEM private key file (the chart mounts `git.github.existingSecret` / `git.github.key` at `/run/git-host/<key>`). | `v0.0.1` | [Connect a Git host](./connect-a-git-host.md) |
| `GITHUB_API_URL` | `orchestrator` | `https://api.github.com` | `git.github.apiUrl` | GitHub REST API base URL (set for GitHub Enterprise Server, for example `https://github.example.com/api/v3`). | `v0.0.1` | [Connect a Git host](./connect-a-git-host.md) |
| `GITHUB_WEB_URL` | `orchestrator` | `https://github.com` (or `GITHUB_API_URL` without `/api/v3`) | `git.github.webUrl` | GitHub web base URL used for HTTPS git remotes and branch/compare links. | `v0.0.1` | [Connect a Git host](./connect-a-git-host.md) |
| `GITLAB_TOKEN_FILE` | `orchestrator` | Required when `GIT_HOST=gitlab` | Set by chart (do not override) | Path to the GitLab project or group access token file with `write_repository` and `api` scopes (the chart mounts `git.gitlab.existingSecret` / `git.gitlab.key` at `/run/git-host/<key>`). | `v0.0.1` | [Connect a Git host](./connect-a-git-host.md) |
| `GITLAB_BASE_URL` | `orchestrator` | `https://gitlab.com` | `git.gitlab.baseUrl` | GitLab instance base URL for HTTPS git remotes and Merge Requests REST API v4 calls. | `v0.0.1` | [Connect a Git host](./connect-a-git-host.md) |
| `ASYNC_TASK_GRANT_SECRET` | `orchestrator` | Unset | `grant.existingSecret` | Shared HMAC secret (at least 32 characters) used by `@temporal-code-agent/grant-backstage` to verify Backstage AI Chat task grants (Secret key `ASYNC_TASK_GRANT_SECRET`). | `v0.0.1` | [Start runs](./start-runs.md) |
| `ASYNC_TASK_GRANT_AUDIENCE` | `orchestrator` | `code-agent-worker` | `grant.existingSecret` | Expected `audience` claim when verifying Backstage AI Chat task grants (optional Secret key `ASYNC_TASK_GRANT_AUDIENCE`). | `v0.0.1` | [Start runs](./start-runs.md) |
| `ALLOW_UNVERIFIED_RUNS` | `orchestrator` | `false` | `grant.allowUnverifiedRuns` | Allows runs without a verified grant token when set to `true` (for trusted networks, CI revise jobs, or local development). | `v0.0.1` | [Start runs](./start-runs.md) |
| `UPSERT_SEARCH_ATTRIBUTES` | `orchestrator` | `true` | `upsertSearchAttributes` | Upserts `ApprovalPending`, `ApprovalGroups`, and `ReauthPending` search attributes while a run waits (`false`, `0`, `off`, or `no` disables upserts). | `v0.1.0` | [Revise mode and human wait](./revise-and-human-wait.md) |
| `REPO_ACCESS_ENABLED` | `orchestrator` | `false` | `repoAccess.enabled` | Enables per-run repository lists, `GET /repos`, and the built-in `request_repo_access` MCP tool (`true`, `1`, `on`, or `yes`). | `v0.1.0` | [Read-only repository access](./repository-access.md) |
| `REPO_MEMORY_ENABLED` | `orchestrator`, `sandbox` | `false` | `repoMemory.enabled` | Enables `.ai-chat/memory/*.md` coder prompt guidance and post-push memory extraction commits (`true`, `1`, `on`, or `yes`). | `v0.1.0` | [Repository memory](./repository-memory.md) |
| `REPO_MEMORY_MODEL` | `orchestrator` | Value of `LLM_MODEL` | Not set by chart | Optional model identifier overriding `LLM_MODEL` for the post-push `proposeRepoMemory` extraction call. | `v0.1.0` | [Repository memory](./repository-memory.md) |
| `REPO_MEMORY_INSTRUCTIONS` | `orchestrator` | Unset | `repoMemory.instructions` | Optional additional team instructions (at most 4000 characters) appended to the post-push `proposeRepoMemory` system prompt while preserving built-in JSON format, original-language, and untrusted-data rules. | `v0.2.0` | [Repository memory](./repository-memory.md) |
| `MCP_UPSTREAMS_FILE` | `orchestrator` | Unset | Set by chart (do not override) | Path to the MCP gateway JSON configuration file (mounted by the chart at `/etc/mcp/upstreams.json` from `mcp.config` when `mcp.enabled=true`). | `v0.1.0` | [MCP gateway](./mcp-gateway.md) |
| `MCP_UPSTREAMS` | `orchestrator` | Unset | Not set by chart | Inline JSON MCP gateway configuration for Docker Compose or local runs only; setting both `MCP_UPSTREAMS` and `MCP_UPSTREAMS_FILE` (`mcp.enabled=true`) fails startup. | `v0.1.0` | [MCP gateway](./mcp-gateway.md) |
| `MCP_PUBLIC_URL` | `orchestrator` | `LLM_PUBLIC_URL` with trailing `/v1` replaced by `/mcp` | `mcp.publicUrl` | Sandbox-facing URL for the orchestrator `POST /mcp` endpoint. | `v0.1.0` | [MCP gateway](./mcp-gateway.md) |
| `<MCP_STATIC_TOKEN_ENV>` | `orchestrator` | Required per `static` upstream | `mcp.staticTokens.<ENV_NAME>` | User-defined environment variable holding the bearer token for an upstream with `auth.type: "static"` (`auth.tokenEnv`, matching `^[A-Z_][A-Z0-9_]*$`). | `v0.1.0` | [MCP gateway](./mcp-gateway.md) |
| `TOKEN_EXCHANGE_ENABLED` | `orchestrator` | `false` | `tokenExchange.enabled` | Master switch enabling OAuth 2.0 token exchange (`token-exchange` and `twoStageExchange`) and encrypted user tickets (`true` or `false`). When set to `true`, the orchestrator loads the `@temporal-code-agent/auth-keycloak` adapter at runtime. | `v0.1.0` | [Token exchange](./token-exchange.md) |
| `TOKEN_EXCHANGE_KEY` | `orchestrator` | Required when `TOKEN_EXCHANGE_ENABLED=true` | `tokenExchange.keySecret`, `tokenExchange.keySecretKey` | Base64- or base64url-encoded 32-byte symmetric key shared with Backstage AI Chat to decrypt user tickets. | `v0.1.0` | [Token exchange](./token-exchange.md) |
| `TOKEN_EXCHANGE_TOKEN_URL` | `orchestrator` | Derived from `TOKEN_EXCHANGE_BASE_URL` and `TOKEN_EXCHANGE_REALM` | `tokenExchange.tokenUrl` | Full OAuth 2.0 / OIDC token endpoint URL; takes precedence over `TOKEN_EXCHANGE_BASE_URL` and `TOKEN_EXCHANGE_REALM`. | `v0.1.0` | [Token exchange](./token-exchange.md) |
| `TOKEN_EXCHANGE_REVOKE_URL` | `orchestrator` | Derived from `TOKEN_EXCHANGE_BASE_URL`/`TOKEN_EXCHANGE_REALM`, or from `TOKEN_EXCHANGE_TOKEN_URL` when ending in `/token` | `tokenExchange.revokeUrl` | Optional OAuth 2.0 token revocation endpoint URL; takes precedence over derived revocation URLs. If `TOKEN_EXCHANGE_TOKEN_URL` does not end in `/token` and this is unset, startup logs a warning and revocation is skipped. | `v0.2.0` | [Token exchange](./token-exchange.md) |
| `TOKEN_EXCHANGE_REVOKE_OPAQUE` | `orchestrator` | `false` | `tokenExchange.revokeOpaque` | Also revoke a refresh token that has no readable `typ`, such as an opaque token (`true` or `false`). A token with `typ: "Refresh"` is never revoked. Set it only when revoking such a token does not sign the user out. | `v0.4.0` | [Token exchange](./token-exchange.md) |
| `TOKEN_EXCHANGE_BASE_URL` | `orchestrator` | Required with `TOKEN_EXCHANGE_REALM` when `TOKEN_EXCHANGE_TOKEN_URL` is unset | `tokenExchange.baseUrl` | Keycloak base URL used to construct `<baseUrl>/realms/<realm>/protocol/openid-connect/token`. | `v0.1.0` | [Token exchange](./token-exchange.md) |
| `TOKEN_EXCHANGE_REALM` | `orchestrator` | Required with `TOKEN_EXCHANGE_BASE_URL` when `TOKEN_EXCHANGE_TOKEN_URL` is unset | `tokenExchange.realm` | Keycloak realm name paired with `TOKEN_EXCHANGE_BASE_URL` when `TOKEN_EXCHANGE_TOKEN_URL` is unset. | `v0.1.0` | [Token exchange](./token-exchange.md) |
| `TOKEN_EXCHANGE_CLIENT_ID` | `orchestrator` | Required when `TOKEN_EXCHANGE_ENABLED=true` | `tokenExchange.clientId` | Keycloak client ID shared with Backstage AI Chat for token refresh and RFC 8693 token exchange. | `v0.1.0` | [Token exchange](./token-exchange.md) |
| `TOKEN_EXCHANGE_CLIENT_SECRET` | `orchestrator` | Required when `TOKEN_EXCHANGE_ENABLED=true` | `tokenExchange.existingSecret`, `tokenExchange.clientSecretKey` | Keycloak client secret for `TOKEN_EXCHANGE_CLIENT_ID`. | `v0.1.0` | [Token exchange](./token-exchange.md) |
| `TOKEN_EXCHANGE_REFRESH_INTERVAL` | `orchestrator` | `600` (`10m`) | `tokenExchange.refreshIntervalSeconds` | Interval between background token refreshes while a run with a user ticket waits (seconds, or number with `ms`, `s`, `m`, `h`; minimum `1s`). | `v0.1.0` | [Token exchange](./token-exchange.md) |
| `SANDBOX_DNS_HOST` | `orchestrator` | `sandbox` | Set by chart (do not override) | Headless Service DNS hostname queried by the orchestrator as a fallback when discovering live sandbox shards. | `v0.0.1` | — |
| `SANDBOX_MAX_SHARDS` | `orchestrator` | `32` | Not set by chart | Upper bound on `agent-sandbox-<N>` task queues probed via Temporal `DescribeTaskQueue` during sandbox discovery. | `v0.0.1` | [Storage and scaling](./storage-and-scaling.md) |
| `SANDBOX_AUTH_SECRET` | `orchestrator` | Required (32 characters or more) | `sandbox.auth.existingSecret`, `sandbox.auth.secret` | Signs the token of each sandbox shard. The token init step of a sandbox pod reads it too; the sandbox container never gets it. | `v0.3.1` | — |
| `SANDBOX_AUTH_TOKEN_FILE` | `sandbox` | Required | Set by chart (do not override) | File with the token of the shard. The `sandbox-token` step writes it and the sandbox reads it. Code that runs in the sandbox pod can read this file; the token opens the task routes of its own shard only. | `v0.3.1` | — |
| `ORCHESTRATOR_URL` | `sandbox` | `http://orchestrator:8080` | Set by chart (do not override) | Base URL of the orchestrator port where the sandbox takes its tasks. | `v0.3.1` | — |
| `SANDBOX_SHARD` | `sandbox` | `0` | Set by chart (do not override) | Non-negative integer shard index selecting the `agent-sandbox-<shard>` task queue polled by the sandbox pod (`apps.kubernetes.io/pod-index` in the chart). | `v0.0.1` | — |
| `WORKSPACE_ROOT` | `sandbox` | `/workspace` | Not set by chart | Root directory for sandbox git mirrors, worktrees, locks, and read-only `refs/` checkouts; must match the sandbox `/workspace` volume mount. | `v0.0.1` | — |
| `HEARTBEAT_MS` | `sandbox` | `30000` (30 s) | Not set by chart | Interval in milliseconds between Temporal activity heartbeats emitted during workspace preparation, agent execution, and verification. | `v0.0.1` | [Storage and scaling](./storage-and-scaling.md) |
| `AGENT_RUNNER` | `sandbox` | `opencode` | Not set by chart | Selects the sandbox `AgentRunner` implementation (currently only `opencode` is supported). | `v0.0.1` | — |
| `AGENT_PROMPT_RESEARCHER` | `sandbox` | Built-in researcher prompt | `sandbox.prompts.researcher` | Optional custom role prompt that **replaces the entire built-in researcher prompt** (not appended). See [Custom Role Prompts](#custom-role-prompts). | `v0.2.0` | [Connect a model](./connect-a-model.md) |
| `AGENT_PROMPT_CODER` | `sandbox` | Built-in coder prompt | `sandbox.prompts.coder` | Optional custom role prompt that **replaces the entire built-in coder prompt** (not appended). See [Custom Role Prompts](#custom-role-prompts). | `v0.2.0` | [Connect a model](./connect-a-model.md) |
| `AGENT_REASONING_EFFORT` | `sandbox` | Unset (not sent) | Not set by chart | Value of `reasoning_effort` in every OpenCode model request, for example `low`. It is not validated; use a value that the upstream model accepts. | `v0.2.0` | [Connect a model](./connect-a-model.md) |
| `WORKSPACE_IDLE_TTL_DAYS` | `orchestrator` | `7` | Not set by chart | Days of inactivity before an active workspace transitions to an `expired` tombstone. See [Workspaces](./workspaces.md). | `v0.2.0` | [Workspaces and snapshots](./workspaces.md) |
| `WORKSPACE_MAX_LIFETIME_DAYS` | `orchestrator` | `30` | Not set by chart | Admin hard maximum lifetime in days from workspace creation regardless of heartbeats. See [Workspaces](./workspaces.md). | `v0.2.0` | [Workspaces and snapshots](./workspaces.md) |
| `WORKSPACE_TOMBSTONE_DAYS` | `orchestrator` | `30` | Not set by chart | Days to retain `expired` or `destroyed` workspace tombstones before purging them. See [Workspaces](./workspaces.md). | `v0.2.0` | [Workspaces and snapshots](./workspaces.md) |
| `WORKSPACE_LEASE_TTL_MS` | `orchestrator` | `120000` (2 min) | Not set by chart | Workspace lease TTL in milliseconds used during running activities; during human, reauth, or approval waits, leases switch to a bounded 25-minute wait TTL with coarse renewal. See [Workspaces](./workspaces.md). | `v0.2.0` | [Workspaces and snapshots](./workspaces.md) |
| `WORKSPACE_LEASE_HEARTBEAT_MS` | `orchestrator` | `30000` (30 s) | Not set by chart | Heartbeat interval in milliseconds for renewing active workspace leases during running activities (must be smaller than `WORKSPACE_LEASE_TTL_MS`); during human, reauth, or approval waits, renewals switch to a coarse interval of up to 10 minutes. See [Workspaces](./workspaces.md). | `v0.2.0` | [Workspaces and snapshots](./workspaces.md) |
| `WORKSPACE_SNAPSHOT_MAX_BYTES` | `orchestrator`, `sandbox` | Value of `MAX_PATCH_BYTES` (`20971520`) | Not set by chart | Maximum gzipped workspace snapshot size in bytes. Overrides `MAX_PATCH_BYTES` independently (whether larger or smaller) and falls back to `MAX_PATCH_BYTES` when unset; oversized snapshots fail with `snapshot_too_large` and preserve the previous snapshot. | `v0.2.0` | [Workspaces and snapshots](./workspaces.md) |
| `SANDBOX_BASH_EXTRA_ALLOW` | `sandbox` | Unset | Not set by chart | Optional comma-separated OpenCode bash command allowlist patterns appended to the STS soft guard allowlist (explicit deny rules still take precedence). See [Workspaces](./workspaces.md#sts-soft-guard-not-hard-isolation). | `v0.2.0` | [Workspaces and snapshots](./workspaces.md) |
| `CODE_AGENT_MAX_TOKENS_PER_ATTEMPT` | `orchestrator` | `200000` | Not set by chart | Token limit of one attempt of a `codeAgentWorkflow` run: a positive integer or `unlimited`. A `researcher` run gets this limit once. A `coder` run gets it multiplied by `maxVerifyAttempts`. | `v0.3.0` | — |
| `DELEGATION_BACKSTAGE_BASE_URL` | `orchestrator` | Unset | Not set by chart | Backstage backend base URL used by `deliverDelegationResult` to invoke the owner result-delivery action (`/api/<pluginId>/.backstage/actions/v1/actions/<actionId>/invoke`). See [Delegation](./delegation.md). | `v0.2.0` | [Delegation and quota workflows](./delegation.md) |
| `DELEGATION_BACKSTAGE_AUTH_URL` | `orchestrator` | `<DELEGATION_BACKSTAGE_BASE_URL>/api/auth/keycloak-bearer/refresh` | Not set by chart | Optional override URL for exchanging a refreshed Keycloak access token into a Backstage user token during delegation result delivery. See [Delegation](./delegation.md). | `v0.2.0` | [Delegation and quota workflows](./delegation.md) |
| `DELEGATION_RESULT_PLUGIN_ID` | `orchestrator` | `ai-chat` | Not set by chart | Backstage plugin ID hosting the delegation result-delivery action. See [Delegation](./delegation.md#result-delivery). | `v0.2.0` | [Delegation and quota workflows](./delegation.md) |
| `DELEGATION_RESULT_ACTION_ID` | `orchestrator` | `deliver-delegation-result` | Not set by chart | Backstage action ID invoked by `deliverDelegationResult` (must declare `destructive: false` for write-scoped delegation tokens). See [Delegation](./delegation.md#result-delivery). | `v0.2.0` | [Delegation and quota workflows](./delegation.md) |
| `DELEGATION_MAX_CONCURRENT_PER_USER` | `orchestrator` | `2` | Not set by chart | Default maximum concurrent active delegation chains per user enforced by `userQuotaWorkflow` (integer `1`–`20`). See [Delegation](./delegation.md). | `v0.2.0` | [Delegation and quota workflows](./delegation.md) |
| `DELEGATION_MAX_STEPS` | `orchestrator` | `10` | `delegation.maxSteps` | Most steps in a delegation: a positive integer or `unlimited`. Also the default for a plan without this limit. See [Budgets](./delegation.md#budgets). | `v0.2.0` | [Delegation and quota workflows](./delegation.md) |
| `DELEGATION_MAX_TOOL_CALLS` | `orchestrator` | `40` | `delegation.maxToolCalls` | Most tool calls of the agent steps in a delegation: a positive integer or `unlimited`. Also the default for a plan without this limit. See [Budgets](./delegation.md#budgets). | `v0.2.0` | [Delegation and quota workflows](./delegation.md) |
| `DELEGATION_MAX_TOKENS` | `orchestrator` | `500000` | `delegation.maxTokens` | Most tokens of the agent steps in a delegation: a positive integer or `unlimited`. Also the default for a plan without this limit. See [Budgets](./delegation.md#budgets). | `v0.2.0` | [Delegation and quota workflows](./delegation.md) |
| `DELEGATION_MAX_EXECUTION_SECONDS` | `orchestrator` | `7200` | `delegation.maxExecutionSeconds` | Longest execution time of the agent steps in a delegation, in seconds: a positive integer or `unlimited`. Also the default for a plan without this limit. See [Budgets](./delegation.md#budgets). | `v0.2.0` | [Delegation and quota workflows](./delegation.md) |

## Helm Chart Values Mapping

The table below maps [`charts/temporal-code-agent/values.yaml`](../charts/temporal-code-agent/values.yaml) fields to the environment variables, volumes, and Kubernetes resources they control.

| Chart value | Default | Effect / environment variable |
|---|---|---|
| `image.orchestrator.repository`, `image.orchestrator.tag` | `ghcr.io/kwkevinchan/temporal-code-agent/orchestrator`, `""` (`appVersion`) | Orchestrator container image. |
| `image.sandbox.repository`, `image.sandbox.tag` | `ghcr.io/kwkevinchan/temporal-code-agent/sandbox`, `""` (`appVersion`) | Sandbox container image. |
| `image.pullPolicy`, `imagePullSecrets` | `IfNotPresent`, `[]` | Image pull policy and registry pull Secrets on both pods. |
| `temporal.address` | `""` (required) | Sets `TEMPORAL_ADDRESS` on `orchestrator`. |
| `temporal.namespace` | `default` | Sets `TEMPORAL_NAMESPACE` on `orchestrator`. |
| `llm.existingSecret` | `""` | Existing Secret supplying `LLM_BASE_URL`, `LLM_MODEL`, and either `LLM_API_KEY` (when `llm.oauth.enabled=false`) or `LLM_OAUTH_CLIENT_SECRET` (when `llm.oauth.enabled=true`; may also provide `LLM_OAUTH_TOKEN_URL`, `LLM_OAUTH_CLIENT_ID`, and optional `LLM_OAUTH_SCOPE`, `LLM_OAUTH_AUDIENCE`, `LLM_OAUTH_REFRESH_SKEW_SECONDS`) to `orchestrator`. |
| `llm.baseUrl`, `llm.apiKey`, `llm.model` | `""` | Creates `<fullname>-llm` Secret with `LLM_BASE_URL`, `LLM_MODEL`, and `LLM_API_KEY` (static mode) when `llm.existingSecret` is empty. |
| `llm.oauth.enabled` | `false` | Switches `orchestrator` LLM auth from static `LLM_API_KEY` to OAuth 2.0 `client_credentials` (`LLM_OAUTH_*`); never injected into `sandbox`. |
| `llm.oauth.tokenUrl`, `llm.oauth.clientId` | `""`, `""` | Sets `LLM_OAUTH_TOKEN_URL` and `LLM_OAUTH_CLIENT_ID` on `orchestrator` when `llm.oauth.enabled=true` (falls back to keys in `llm.existingSecret` when unset). |
| `llm.oauth.clientSecret`, `llm.oauth.existingSecret`, `llm.oauth.clientSecretKey` | `""`, `""`, `LLM_OAUTH_CLIENT_SECRET` | Supplies `LLM_OAUTH_CLIENT_SECRET` via `secretKeyRef` from `llm.oauth.existingSecret`, `llm.existingSecret`, or the chart-managed `<fullname>-llm` Secret. |
| `llm.oauth.scope`, `llm.oauth.audience`, `llm.oauth.refreshSkewSeconds` | `""`, `""`, `""` | Optional `LLM_OAUTH_SCOPE`, `LLM_OAUTH_AUDIENCE`, and `LLM_OAUTH_REFRESH_SKEW_SECONDS` on `orchestrator` when `llm.oauth.enabled=true` (optional keys in `llm.existingSecret` when unset). |
| `git.host` | `ssh` | Selects `ssh` (omits `GIT_HOST`), `github` (`GIT_HOST=github`), or `gitlab` (`GIT_HOST=gitlab`). |
| `git.allowedRepos` | `[]` (required non-empty) | Comma-joined into `GIT_ALLOWED_REPOS` on `orchestrator`. |
| `git.writableRepos` | `[]` | Comma-joined into `GIT_WRITABLE_REPOS` when non-empty. |
| `git.readableRepos` | `[]` | Comma-joined into `GIT_READABLE_REPOS` when non-empty. |
| `git.blockedPaths` | `[]` | Comma-joined into `GIT_BLOCKED_PATHS` when non-empty. |
| `git.ssh.existingSecret`, `git.ssh.key` | `""`, `id` | Required when `git.host=ssh`; mounts the Secret, copies the key to `/tmp/id` (`0600`), and sets `GIT_SSH_KEY_FILE=/tmp/id`. |
| `git.github.appId` | `""` | Sets `GITHUB_APP_ID` when `git.host=github`. |
| `git.github.existingSecret`, `git.github.key` | `""`, `private-key.pem` | Mounts the App PEM Secret and sets `GITHUB_APP_PRIVATE_KEY_FILE=/run/git-host/<key>` when `git.host=github`. |
| `git.github.apiUrl`, `git.github.webUrl` | `""`, `""` | Sets `GITHUB_API_URL` and `GITHUB_WEB_URL` when non-empty and `git.host=github`. |
| `git.gitlab.existingSecret`, `git.gitlab.key` | `""`, `token` | Mounts the token Secret and sets `GITLAB_TOKEN_FILE=/run/git-host/<key>` when `git.host=gitlab`. |
| `git.gitlab.baseUrl` | `""` | Sets `GITLAB_BASE_URL` when non-empty and `git.host=gitlab`. |
| `store.type` | `memory` | `memory` omits `ORCHESTRATOR_STORE`; `postgres` sets `ORCHESTRATOR_STORE=postgres`. |
| `store.postgres.existingSecret`, `store.postgres.key` | `""`, `DATABASE_URL` | Populates `DATABASE_URL` from `secretKeyRef` when `store.type=postgres`. |
| `grant.existingSecret` | `""` | Populates `ASYNC_TASK_GRANT_SECRET` and optional `ASYNC_TASK_GRANT_AUDIENCE` from `secretKeyRef` when non-empty. |
| `grant.allowUnverifiedRuns` | `false` | Sets `ALLOW_UNVERIFIED_RUNS` (`"true"` or `"false"`). |
| `upsertSearchAttributes` | `true` | Renders `UPSERT_SEARCH_ATTRIBUTES="false"` when set to `false` (omitted when `true`, which defaults to on). |
| `delegation.maxSteps`, `delegation.maxToolCalls`, `delegation.maxTokens`, `delegation.maxExecutionSeconds` | `""`, `""`, `""`, `""` | Set `DELEGATION_MAX_STEPS`, `DELEGATION_MAX_TOOL_CALLS`, `DELEGATION_MAX_TOKENS`, and `DELEGATION_MAX_EXECUTION_SECONDS` on `orchestrator` when non-empty. |
| `orchestrator.replicas` | `1` | Orchestrator Deployment replica count (`> 1` requires `store.type=postgres`). |
| `orchestrator.extraEnv` | `[]` | Extra Kubernetes `env` entries appended to the orchestrator container. |
| `orchestrator.resources`, `orchestrator.nodeSelector`, `orchestrator.affinity` | `{}` | Pod resources, node selector, and affinity for `orchestrator`. |
| `orchestrator.tolerations` | `[]` | Pod tolerations for `orchestrator`. |
| `sandbox.replicas` | `1` | Sandbox StatefulSet replica count (`agent-sandbox-0` .. `agent-sandbox-<N-1>`). |
| `sandbox.auth.existingSecret` | `""` | Existing Secret with key `SANDBOX_AUTH_SECRET`. Set this or `sandbox.auth.secret`. |
| `sandbox.auth.secret` | `""` | Sets `SANDBOX_AUTH_SECRET` through a Secret that the chart creates. Used only when `existingSecret` is empty. |
| `sandbox.persistence.size`, `sandbox.persistence.storageClass` | `10Gi`, `""` | PersistentVolumeClaim template mounted at `/workspace` on each sandbox pod. |
| `sandbox.prompts.researcher`, `sandbox.prompts.coder` | `""`, `""` | Renders `AGENT_PROMPT_RESEARCHER` and `AGENT_PROMPT_CODER` on `sandbox` when non-empty; **replaces the entire built-in role prompt**. See [Custom Role Prompts](#custom-role-prompts). |
| `sandbox.extraEnv` | `[]` | Extra Kubernetes `env` entries appended to the sandbox container. |
| `sandbox.resources.requests.cpu` | `1` | CPU request on each sandbox pod. |
| `sandbox.resources.requests.memory` | `1Gi` | Memory request on each sandbox pod. |
| `sandbox.resources.limits.cpu` | `2` | CPU limit on each sandbox pod. |
| `sandbox.resources.limits.memory` | `4Gi` | Memory limit on each sandbox pod. |
| `sandbox.tmpSizeLimit` | `""` | Size limit of the `/tmp` `emptyDir` on each sandbox pod. Empty means no limit. |
| `sandbox.nodeSelector`, `sandbox.affinity` | `{}` | Node selector and affinity for `sandbox`. |
| `sandbox.tolerations` | `[]` | Pod tolerations for `sandbox`. |
| `networkPolicy.enabled` | `true` | When `true`, restricts sandbox egress (DNS on port 53, orchestrator port 8080, and HTTPS) and denies all ingress to sandbox pods. The chart sets no NetworkPolicy on the orchestrator. |
| `networkPolicy.httpsExcept` | `[10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16]` | CIDRs excluded from sandbox HTTPS egress to `0.0.0.0/0` on port 443. |
| `admissionPolicy.enabled` | `false` | Optional `ValidatingAdmissionPolicy` (Kubernetes 1.30+) blocking `LoadBalancer`, `NodePort`, and `externalIPs` Services. |
| `repoAccess.enabled` | `false` | Renders `REPO_ACCESS_ENABLED="true"` on `orchestrator` when `true`. |
| `repoMemory.enabled` | `false` | Renders `REPO_MEMORY_ENABLED="true"` on both `orchestrator` and `sandbox` when `true`. |
| `repoMemory.instructions` | `""` | Renders `REPO_MEMORY_INSTRUCTIONS` on `orchestrator` when `repoMemory.enabled=true` and non-empty. |
| `mcp.enabled` | `false` | Renders `<fullname>-orchestrator-mcp` ConfigMap from `mcp.config` and sets `MCP_UPSTREAMS_FILE=/etc/mcp/upstreams.json`. |
| `mcp.publicUrl` | `""` | Sets `MCP_PUBLIC_URL` when `mcp.enabled=true` and non-empty. |
| `mcp.staticTokens` | `{}` | Maps each `<ENV_NAME>` to `{ secretName, key }` as a `secretKeyRef` on `orchestrator` when `mcp.enabled=true`. |
| `mcp.config` | `{}` | JSON document written to `upstreams.json` in the MCP ConfigMap when `mcp.enabled=true`. |
| `tokenExchange.enabled` | `false` | Renders `TOKEN_EXCHANGE_ENABLED="true"` on `orchestrator` when `true` (required for any `token-exchange` upstream). |
| `tokenExchange.existingSecret`, `tokenExchange.clientSecretKey` | `""`, `TOKEN_EXCHANGE_CLIENT_SECRET` | Populates `TOKEN_EXCHANGE_CLIENT_SECRET` from `secretKeyRef` when `tokenExchange.enabled=true` and `tokenExchange.existingSecret` is non-empty. |
| `tokenExchange.clientId` | `""` | Sets `TOKEN_EXCHANGE_CLIENT_ID` when `tokenExchange.enabled=true` and non-empty. |
| `tokenExchange.tokenUrl` | `""` | Sets `TOKEN_EXCHANGE_TOKEN_URL` when `tokenExchange.enabled=true` and non-empty. |
| `tokenExchange.revokeUrl` | `""` | Sets `TOKEN_EXCHANGE_REVOKE_URL` when `tokenExchange.enabled=true` and non-empty. |
| `tokenExchange.revokeOpaque` | `false` | Sets `TOKEN_EXCHANGE_REVOKE_OPAQUE="true"` when `tokenExchange.enabled=true` and `true`. |
| `tokenExchange.baseUrl`, `tokenExchange.realm` | `""`, `""` | Sets `TOKEN_EXCHANGE_BASE_URL` and `TOKEN_EXCHANGE_REALM` when `tokenExchange.enabled=true` and non-empty. |
| `tokenExchange.keySecret`, `tokenExchange.keySecretKey` | `""`, `TOKEN_EXCHANGE_KEY` | Populates `TOKEN_EXCHANGE_KEY` from `secretKeyRef` when `tokenExchange.enabled=true` and `tokenExchange.keySecret` is non-empty. |
| `tokenExchange.refreshIntervalSeconds` | `600` | Sets `TOKEN_EXCHANGE_REFRESH_INTERVAL` when `tokenExchange.enabled=true` and non-zero. |

### Custom Role Prompts

Setting `AGENT_PROMPT_RESEARCHER` / `AGENT_PROMPT_CODER` (or the corresponding Helm values `sandbox.prompts.researcher` / `sandbox.prompts.coder`) **replaces the entire built-in role prompt** rather than appending to it. When set, the following built-in instructions are omitted unless you include them in your custom prompt:

- **Researcher**: read-only code researcher role framing; instruction not to modify files; starting with targeted `grep`/`glob` searches, reading only the relevant files and functions, and stopping once the answer is verified; instruction to be concrete (naming files and functions); and the response format instruction (short answer of at most 1500 characters in the language of the question).
- **Coder**: keeping changes small and focused; not touching unrelated files, `.git`, or CI workflow files, and not committing build output or `node_modules`; starting with targeted `grep`/`glob` searches and reading only what is needed; writing `.code-agent/question.md` only when stuck, or when the task is ambiguous or underspecified and requires a human decision, and then stopping without more exploration or tests; running targeted shell commands to test changes (noting the workflow runs an automated verify step afterwards); and the completion summary instruction (at most 800 characters covering what changed, commands run, and pass/fail status, in the language of the task).

Automatic runtime suffixes remain appended: `.ai-chat/memory/*.md` / `.code-agent/memory.md` guidance for `coder` when `REPO_MEMORY_ENABLED=true`, and the read-only reference-repository notice when reference repositories are attached.

**Security boundaries are not enforced by prompts.** The boundaries are the sandbox pod and its `NetworkPolicy`, and the orchestrator proxy, which holds the credentials and applies the per-run token quota (HTTP `403` with `error.code: "token_limit_reached"`). OpenCode tool permissions (`TOOL_RULES` and `referencePermissions` in `packages/sandbox-sts/src/openCodeRunner.ts`) limit what the agent does with its tools. They prevent accidents and do not isolate. See [Workspaces](./workspaces.md#sts-soft-guard-not-hard-isolation).

### Setting `Not set by chart` Variables with `extraEnv`

Variables marked `Not set by chart` (such as `REPO_MEMORY_MODEL`, `SANDBOX_MAX_SHARDS`, `MAX_PATCH_BYTES`, or `HEARTBEAT_MS`) can be passed through `orchestrator.extraEnv` and `sandbox.extraEnv`:

```yaml
repoMemory:
  enabled: true

orchestrator:
  extraEnv:
    - name: REPO_MEMORY_MODEL
      value: example/fast-extraction-model
    - name: SANDBOX_MAX_SHARDS
      value: "64"
    - name: MAX_PATCH_BYTES
      value: "52428800"

sandbox:
  replicas: 40
  extraEnv:
    - name: HEARTBEAT_MS
      value: "15000"
    - name: MAX_PATCH_BYTES
      value: "52428800"
```

Keep these constraints in mind when using `extraEnv`:

- Do not set `MCP_UPSTREAMS` via `orchestrator.extraEnv` when `mcp.enabled: true`: the chart already sets `MCP_UPSTREAMS_FILE`, and setting both variables fails startup. Use `mcp.config` in Helm deployments and reserve `MCP_UPSTREAMS` for Docker Compose or local runs.
- Do not change `WORKSPACE_ROOT` unless the sandbox StatefulSet volume mount path (`/workspace`) is changed to match.
- Do not change `PROXY_PORT` in chart deployments because the orchestrator `Service` and the sandbox `NetworkPolicy` egress rule both target orchestrator port `8080`.
- When overriding `MAX_PATCH_BYTES`, set the same byte limit in both `orchestrator.extraEnv` and `sandbox.extraEnv`.

## Required LLM Configuration

The orchestrator has no vendor defaults. Every deployment requires `LLM_BASE_URL` and `LLM_MODEL`, plus **one** of two mutually exclusive upstream authentication modes (held only by the orchestrator and never exposed to sandboxes):

- **Static API key**:
  - `LLM_API_KEY` — upstream API key sent as `Authorization: Bearer <LLM_API_KEY>`
- **OAuth 2.0 `client_credentials`**:
  - `LLM_OAUTH_TOKEN_URL` — token endpoint URL (`http://` or `https://`)
  - `LLM_OAUTH_CLIENT_ID` — OAuth client ID
  - `LLM_OAUTH_CLIENT_SECRET` — OAuth client secret
  - Optional: `LLM_OAUTH_SCOPE`, `LLM_OAUTH_AUDIENCE`, `LLM_OAUTH_REFRESH_SKEW_SECONDS` (default `60`, clamped to half the token TTL for short-lived tokens)

If any required variable is unset or blank, or if both `LLM_API_KEY` and any `LLM_OAUTH_*` variable are set together, the orchestrator exits immediately at startup without printing secret values.

## Grant Verification

Core depends only on the `GrantVerifier` interface in `@temporal-code-agent/core/grant`:

- **Custom verifier**: implement `GrantVerifier` and wrap it with `withReplayProtection(verifier, { allowWithoutGrant, jtiStore })`.
- **Backstage AI Chat adapter**: `@temporal-code-agent/grant-backstage` verifies v1 HMAC-SHA256 async-task grants standalone via `node:crypto` (zero external Backstage npm dependencies); set `ASYNC_TASK_GRANT_SECRET` (at least 32 characters; optional `ASYNC_TASK_GRANT_AUDIENCE`).
- **Without Backstage**: set `ALLOW_UNVERIFIED_RUNS=true` only when starting workflows directly on a trusted network.

## Git Host Configuration

Set `GIT_HOST` on the orchestrator (`github`, `gitlab`, or unset for SSH fallback) along with `GIT_ALLOWED_REPOS`:

- **GitHub App (`GIT_HOST=github`)**: `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_FILE`, optional `GITHUB_API_URL`.
- **GitLab Token (`GIT_HOST=gitlab`)**: `GITLAB_TOKEN_FILE`, optional `GITLAB_BASE_URL`. Mark CI/CD secret variables as **Protected** so unprotected `code-agent/*` branches cannot access them.
- **Blocked CI paths**: `.github/workflows/**`, `.gitlab-ci.yml`, and `.gitlab/**` are blocked by default before commit/push; append extra globs via `GIT_BLOCKED_PATHS`.
- **Writable and readable lists**: `GIT_WRITABLE_REPOS` is unioned with `GIT_ALLOWED_REPOS`. That union is the writable list, and `GIT_ALLOWED_REPOS` stays an alias of it. `GIT_READABLE_REPOS` is unioned with the writable list to form the readable list. When the two new variables are unset, both lists are exactly `GIT_ALLOWED_REPOS`, whether or not repository access is enabled. `sourceFor` and bundle creation use the readable list. With repository access on, a bundle the proxy already granted to a run is fetched even when that repository is not on the readable list; that is how a human approval becomes a checkout. `pushPatch` always requires the writable list: a repository that is only readable, or only granted to a run, is refused with `repo not writable` when it is readable and not writable, and with `repo not allowed` when it is not readable. A repository on neither list is still `repo not allowed` for `sourceFor` and for a push.
- **Repository allowlist wildcards**: Entries in `GIT_ALLOWED_REPOS`, `GIT_WRITABLE_REPOS`, and `GIT_READABLE_REPOS` support three forms:
  - Exact paths (`owner/repo`, `corp/sub/repo`)
  - Single-level org/group wildcards (`owner/*`, `corp/team/*`), matching repositories **exactly one segment** under the prefix (for example `my-org/*` matches `my-org/app` and rejects `my-org/sub/app`)
  - Recursive GitLab group wildcards (`corp/platform/**`), matching repositories **one or more segments** under the group and its subgroups (for example `corp/platform/api` and `corp/platform/team-a/web`, while rejecting `corp/platform` itself and `corp/platform-other/api`)
  - Security guardrails: bare wildcards (`*`, `**`, `/*`, `/**`), empty prefixes, middle or partial wildcards (`a/*/b`, `org/app-*`), and invalid candidate repository paths (`..`, `//`, leading/trailing `/`, or failing `host.validateRepo(repo)`) are always rejected.

## Orchestrator Store

By default, run keys, run-level state (`orchestrator_runs`), consumed grant `jti` entries, repository grants, bundle downloads, and uploaded patches are stored in memory/local disk (`ORCHESTRATOR_STORE=memory`). For multi-replica or restart-safe deployments, set `ORCHESTRATOR_STORE=postgres` and `DATABASE_URL`.

## Workflow input limits and verification

These limits are workflow input fields or code constants. They are not environment variables, and [`values.yaml`](../charts/temporal-code-agent/values.yaml) has no keys for them.

| Name | Default | Bound |
|---|---|---|
| `maxVerifyAttempts` | `3` | Integer from 1 through 10. |
| `maxRevisions` | `3` | Integer from 1 through 10. |
| `humanAnswerTimeoutHours` | `12` | Greater than 0 and less than 24. |
| `MAX_SPEC_CHARS` | `32000` | Unicode code points. Longer `spec` text is truncated to the head and the tail. |
| Verify command deadline | `600` seconds | One shared deadline for every command in the verify step. Not configurable. |
| Verify output kept | `3000` characters | Head-and-tail truncation of each command's returned output. Not configurable. |
| Verify step buffer | `16000` characters | Output retained from a command before that truncation. Not configurable. |

`verifyCommands` on workflow input, when set, replaces the commands from `.code-agent.json` and from `package.json` detection. See [Verify changes](./verify-changes.md).

Back to the [documentation index](./README.md).
