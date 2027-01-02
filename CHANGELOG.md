# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.4.0] - 2027-01-02

### Added

- Show the target of an `agent` step that waits for approval. `waitingForApproval` of `delegationStatus` has `repo`, `baseBranch`, `publishPr`, and `prTitle` when the step sets them — [Delegation](./docs/delegation.md#temporal-updates-and-queries).
- Count the input, output, cached input, and cache write tokens that the model server reports for a run. `codeAgentWorkflow` results and delegation step outcomes, status, and results carry them as optional `inputTokens`, `outputTokens`, `cachedInputTokens`, and `cacheWriteTokens`, and the LLM proxy logs them for each call. A count that the server never reports is left out. The token budget still counts `total_tokens`.
- Add `TOKEN_EXCHANGE_REVOKE_OPAQUE` (Helm: `tokenExchange.revokeOpaque`, default `false`) to also revoke a refresh token that has no readable `typ`, such as an opaque token. A token with `typ: "Refresh"` is never revoked — [Delegation](./docs/delegation.md#offline-token-handling-and-security).
- Add `publishPr` and `prTitle` to the `agent` step of `delegationWorkflow`. After its checks passed, the orchestrator pushes the changes and opens a pull or merge request, and the step reports the links. In a verified delegation the step runs as a `codeAgentWorkflow` child in the sandbox of the chain: it retries a failed check, detects the checks without `verifyCommands`, pauses for a question or an approval, has 23 hours, does not count toward the limits of the chain, and pushes to `code-agent/<workspaceKey>-<taskId>`. It cannot add steps, and it does not move to another sandbox when the sandbox of the chain is lost. A step with `publishPr` that is added to a running delegation waits for `approveStep`. Upgrade `orchestrator` and `sandbox` together — [Delegation](./docs/delegation.md#publishing-steps).

### Fixed

- Accept `inputTokens`, `outputTokens`, `cachedInputTokens`, and `cacheWriteTokens` in the output of `contracts/code-agent.contract.json` and `contracts/delegation.contract.json`. A `workflow` step with one of these contracts failed its output check when the model server reported the counts.
- Do not keep a pushed diff in the chain-end snapshot, so that a run that reuses the workspace does not push it again. `codeAgentWorkflow` now pushes before it takes the snapshot. Upgrade `orchestrator` and `sandbox` together — [Workspaces](./docs/workspaces.md).
- Refuse to reuse a workspace for another `repo` or `baseBranch` (`workspace_source_mismatch`) — [Workspaces](./docs/workspaces.md).
- Give a child workflow with `target.passWorkspaceLease` a sandbox of its `repo` when no agent step ran before it. It got an empty one before and did not clone the repository — [Delegation](./docs/delegation.md#plan-execution-and-invoketarget).
- Refuse a delegation plan whose agent steps name different `baseBranch` values, or name a `repo` before any step gave a `baseBranch`. `addStep` now refuses a step that cannot share the sandbox of the chain. Delegations that started before the upgrade continue — [Delegation](./docs/delegation.md#plan-execution-and-invoketarget).
- Show the summary of a pushed `coder` run as a Markdown list, with the sandbox commands in a code block. A Markdown renderer put the links and the commands into one paragraph before.
- Refuse a delegation plan whose agent steps cannot share the one sandbox of the chain: more than one `repo`, a step without `repo` before the step with `publishPr: true`, or more than one step with `publishPr: true`. Delegations that started before the upgrade continue — [Delegation](./docs/delegation.md#plan-execution-and-invoketarget).
- Answer a Git commit, push or remote command, `gh`, `glab`, `curl`, and a token lookup in the sandbox with what to do instead of a permission error. The message says whether a pull or merge request follows. Upgrade `orchestrator` and `sandbox` together — [Workspaces](./docs/workspaces.md#sts-soft-guard-not-hard-isolation).
- Tell the coding agent that the sandbox has no Git remote credentials and that it must not try to commit, push or open a pull or merge request. An agent that looked for a way to do so could use up the token budget of the run.
- Revoke a delegation token at the IdP only when it is an offline token (JWT `typ: "Offline"`). When the delegation login and the Backstage sign-in share one Keycloak client, revoking an online refresh token signed the user out of the browser. Any other token is now left alone with a warning, and the stored ticket and in-memory tokens are still removed — [Delegation](./docs/delegation.md#offline-token-handling-and-security).

## [0.3.1] - 2026-12-31

### Added

- Add the Helm value `sandbox.tmpSizeLimit` to limit the size of `/tmp` on a sandbox pod. It is empty by default.
- Add the orchestrator routes `POST /sandbox/<shard>/{poll,heartbeat,result}` and the export `@temporal-code-agent/core/sandboxAuth`.
- Show the input of a `workflow` step that waits for approval. `waitingForApproval` of `delegationStatus` has `input` (secrets redacted), `inputHash`, and `selfAdded`. `approveStep` takes an optional `inputHash` and rejects a value that does not match — [Delegation](./docs/delegation.md#temporal-updates-and-queries).

### Changed

- **Breaking:** a sandbox no longer connects to Temporal. The orchestrator polls the `agent-sandbox-<shard>` queues and hands the tasks to the sandboxes on its port `8080`. Workflow and activity definitions do not change. To upgrade:
  - Upgrade the `orchestrator` and `sandbox` images and the chart together.
  - Set `SANDBOX_AUTH_SECRET` (32 characters or more) on the orchestrator. With Helm, set `sandbox.auth.existingSecret` or `sandbox.auth.secret`; the chart fails without one of them.
  - Outside Helm, run the sandbox image once with `WORKER_ROLE=sandbox-token`, `SANDBOX_AUTH_SECRET`, `SANDBOX_SHARD`, and `SANDBOX_AUTH_TOKEN_FILE`, then give the sandbox `SANDBOX_AUTH_TOKEN_FILE` and `ORCHESTRATOR_URL`. See `deploy/docker-compose.yaml`.
  - The sandbox ignores `TEMPORAL_ADDRESS` and `TEMPORAL_NAMESPACE`, and the sandbox image has no Temporal client or worker.
  - The Helm values `networkPolicy.temporalPeers` and `networkPolicy.temporalPort` are removed.
- The Helm chart sets resource limits on each sandbox pod by default: cpu `2` and memory `4Gi`. If your `sandbox.resources.requests` are higher, set higher limits too, or Kubernetes rejects the pod. A run that needs more memory than the limit is stopped by Kubernetes.

### Fixed

- Stop OpenCode from taking its configuration from the repository in the work directory, so that a `researcher` run is read-only as documented. OpenCode also no longer puts the `AGENTS.md` or `CLAUDE.md` of the repository into the prompt — [Workspaces](./docs/workspaces.md#project-configuration-of-opencode).
- Give each push of `orchestrator` its own Git worktree, run pushes to the same branch one after the other within one replica, keep the process running when `git` exits before it reads its input, and check `GIT_BLOCKED_PATHS` again on the commit that is pushed.
- Enforce the token limit of a run across concurrent requests of the LLM proxy. The proxy books the `max_tokens` of a request before it forwards it, so a request can now be refused with `403 token_limit_reached` while another request of the same run still holds the rest of the limit.
- Limit the LLM proxy to 4 concurrent requests per run key and orchestrator replica (`429 too_many_requests`) and to 8 MiB per request (`413 request_too_large`), send `n` as `1`, and apply the output token cap to `max_completion_tokens` too.
- Redact the text between PEM private key markers as one block only when it is base64 in long pieces, like a key. Other text between the markers stays readable, and long base64 runs in it are still redacted. A recorded write approval now says how many characters each redaction hides.
- Read `.code-agent/question.md` and `.code-agent/memory.md` of a coder run like the other files of the coder: a symlink that leaves the worktree is ignored. A `question.md` that came with the checkout is removed before the run.
- Check the repository of a workspace against the readable list on every resume, also when `REPO_ACCESS_ENABLED` is off. A workspace of a repository that you removed from the list now fails with `workspace_repo_denied`.
- Keep a line of a GitLab merge request description that starts with `/` as text, so that GitLab does not run it as a quick action. Lines of a closed ``` block do not change.

## [0.3.0] - 2026-12-30

### Added

- Add `CODE_AGENT_MAX_TOKENS_PER_ATTEMPT` on `orchestrator` to set the token limit of one attempt of a `codeAgentWorkflow` run: a positive integer or `unlimited`, default `200000`. A `coder` run gets the limit multiplied by `maxVerifyAttempts` — [Configuration reference](./docs/configuration.md#environment-variables).
- Make the title and the description of the pull or merge request of `codeAgentWorkflow` configurable. New optional workflow inputs `prTitle`, `prTemplate` and `prTemplatePath`; repository templates for GitHub and GitLab are detected; operators set `PR_TITLE_PROMPT`, `PR_TITLE_FORMAT`, `PR_DESCRIPTION_TEMPLATE_FILE` or `PR_DESCRIPTION_TEMPLATE` on `sandbox` and `WORKFLOW_UI_BASE_URL` on `orchestrator` — [Pull request title and description](./docs/connect-a-git-host.md#pull-request-title-and-description). The title is now written by the coder from its changes, at most 72 characters, instead of the whole first line of `spec`, and a new pull or merge request now has a description. Upgrade `orchestrator` and `sandbox` together to get both.

### Changed

- Approve a `write_approval` or `repo_access` wait only when the whole `humanAnswer` reply is an approval word. Before, a reply that only started with one approved, so `核准前先問我` or `OK 但是不要` ran the write call. The words `lgtm`, `好`, `可以`, and `沒問題` now approve too. A longer reply such as `yes, go ahead` approved before and is now a rejection: the run continues and the agent gets the reply as the reason.
- Make `workspaceKey` optional in the input of `codeAgentWorkflow`. When it is omitted, the workflow derives one from its workflow ID. A given value must match `^[a-z0-9][a-z0-9-]{0,62}$`, or the workflow fails with `BadInput`.
- Update `examples/backstage/skills/code-agent/SKILL.md` and `docs/revise-and-human-wait.md` so the chat model inspects the `propose_delegation` outcome (`awaiting_confirm`, `auto_approved`, `information_missing`, or failure) instead of always instructing the user to review a confirmation card.
- Write every message of `codeAgentWorkflow` in English: the run summary, the questions of the `revision_limit` and `verify_failed` waits, the retry instructions after a failed verification, the missing patch error, and the omitted-count marker of truncated text (now `... [N characters omitted] ...`). Before, these were in Chinese. If you match the text of a summary or a question, update your patterns. The approval words do not change.
- Translate `examples/backstage/skills/code-agent/SKILL.md` to English. The Chinese version is now `SKILL.zh-TW.md` in the same directory.

## [0.2.0] - 2026-12-24

See [Upgrading from v0.1.x to v0.2.0](./docs/upgrading.md#v01x-to-v020-breaking-changes) before deploying.

### Breaking Changes

- **Drain in-flight workflows before upgrading**: histories started on `v0.1.x` with `subagentType`, `aiChat*`, or `humanAnswer` / `stopRun` / `reauth` signals cannot replay on this version. Let existing runs finish before rolling out new workers.
- Rename workflow input field `subagentType` to `role` (`"researcher"` or `"coder"`).
- Replace `aiChat`, `aiChatGrant`, and `aiChatTicket` envelope fields (and the legacy JSON-string + appended-argument parser) with a single structured object input containing optional `delegation: { requestedBy?, approvedBy?, grant?, ticket? }`.
- Convert `humanAnswer`, `stopRun`, and `reauth` from Temporal signals to validated Temporal Updates. Update Backstage `app-config.yaml` (`temporal.control.allowedUpdates` instead of `allowedSignals`) and `TemporalWorkflow` entity definitions (`spec.messages.updates` and `spec.approval.*.kind: update`).
- Deny `bash` commands of `coder` runs by default. Only an allowlist of common development commands runs; add others with `SANDBOX_BASH_EXTRA_ALLOW`. Before, every command was allowed.
- Run verify commands with `sh -c`, not `sh -lc`. An image that sets `PATH` or other variables in `/etc/profile.d` or `~/.profile` needs a change (see **Fixed**).

### Added

- Add `delegationWorkflow`, which runs a confirmed plan of agent steps and child workflow steps in one shared workspace, with budgets, step approval, and delivery of the result to Backstage. `userQuotaWorkflow` limits the active delegations of each user (`DELEGATION_MAX_CONCURRENT_PER_USER`, default `2`) — [Delegation](./docs/delegation.md). AI Chat needs `@kwkevinchan/backstage-plugin-ai-chat-backend` `0.5.0` or later.
- Support wildcards in `GIT_ALLOWED_REPOS`, `GIT_WRITABLE_REPOS`, and `GIT_READABLE_REPOS`: `owner/*` for one level, and `group/**` for a GitLab group and its subgroups.
- Add `AGENT_PROMPT_RESEARCHER` and `AGENT_PROMPT_CODER` (Helm `sandbox.prompts.*`) to replace the built-in role prompts, and `REPO_MEMORY_INSTRUCTIONS` (Helm `repoMemory.instructions`) to add instructions to the repository memory prompt.
- Add `@temporal-code-agent/auth-keycloak` adapter package for Keycloak OAuth2 token refresh/exchange/revocation and Backstage `keycloak-bearer` two-stage exchange, keeping `@temporal-code-agent/core` IdP-agnostic.
- Publish versioned JSON Schema contract at `contracts/code-agent.contract.json` and embed the matching `spec.contract` block in `examples/backstage/entities.yaml`. The field needs `@kwkevinchan/backstage-plugin-temporal-backend` `0.5.0` or later.
- Abort queued workspace `flock` waiters with retryable `SandboxShutdown` on cancellation and invoke `cleanupWorkspace` from `StatefulSetSandboxProvider.kill`.
- Add first-class workspace resources (`orchestrator_workspaces` in Postgres + in-memory store) with opaque ids, owner isolation, atomic leases, HTTP lease heartbeats (`POST /workspaces/:id/heartbeat`), wait-duration lease extension, parent-to-child lease delegation (`verifyWorkspaceLease` with handle binding), sliding idle TTL / hard lifetime / tombstones, structured error codes (`workspace_not_found`, `workspace_busy`, `workspace_expired`, `workspace_destroyed`, `workspace_lease_lost`, `workspace_lost`, `workspace_base_commit_missing`, `snapshot_too_large`, `workspace_repo_denied`), scratch workspaces, and chain-end gzip snapshots (`POST /workspaces/:id/snapshots`, `GET /workspaces/:id/snapshots/latest`) with `baseCommit` checkout, `--3way` push apply, and OpenCode `session export`/`import` (`-s <sessionId>`).
- Add `AGENT_REASONING_EFFORT` on `sandbox` to send `reasoning_effort` with every OpenCode model request. When it is not set, nothing is sent.
- Add `DELEGATION_MAX_STEPS`, `DELEGATION_MAX_TOOL_CALLS`, `DELEGATION_MAX_TOKENS`, and `DELEGATION_MAX_EXECUTION_SECONDS` on `orchestrator` (Helm `delegation.*`) to set the ceilings of the delegation budgets. Each one is a positive integer or `unlimited`. `limits` in the workflow input, and `maxCallsPerRun` and `maxRunBytes` of the MCP gateway, accept `unlimited` too. The defaults do not change.

### Changed

- Update the example Backstage AI Chat skill (`examples/backstage/skills/code-agent/SKILL.md`) and `docs/revise-and-human-wait.md` to guide AI Chat through delegation (`propose_delegation` with `includeConversation: true` and the confirmation card) instead of direct `temporal:start-workflow` dispatch.
- Change the built-in `researcher` and `coder` prompts. Both now start with targeted `grep`/`glob` searches and read only the relevant files, and `researcher` stops when the answer is verified. `coder` also writes `.code-agent/question.md` when the task is ambiguous or underspecified, so a run can wait for a human more often than before. Custom prompts set with `AGENT_PROMPT_RESEARCHER` or `AGENT_PROMPT_CODER` are unchanged.
- Count only `agent` steps toward the token, tool-call and execution-time limits of a delegation. A `workflow` step has the limits of its own workflow and may run for up to 23 hours, with the workspace lease and the run record renewed. Reported totals still include child workflows. Running delegations keep the old rules (`patched()` marker `delegation-agent-step-limits`).
- Raise the default and the hard ceiling of the token limit of a delegation from `100,000` to `500,000` (`maxTokens`). One model call of an agent step can use more than 10,000 tokens, so the old limit ended before the limit of 40 tool calls.
- A delegation whose last step completes is `completed`, also when that step used more tokens or tool calls than the limit. Before, it was `failed` although all the work was done. The limits still stop the chain before the next step.
- Tell the first agent step of a delegation when no repository is checked out, so that the agent does not search an empty directory.
- Require approval for every `workflow` step that is added to a running delegation.
- Describe `role`, `workspaceKey`, `repo` and `baseBranch` in `contracts/code-agent.contract.json`, and require `repo` and `baseBranch` unless `workspace.scratch` is `true`. The runtime check does not change; clients with a full JSON Schema validator can reject an incomplete input earlier.
- Check the layer direction and the runtime isolation of `packages/core/src` in `scripts/check-boundaries.mjs`.
- Internal refactor, no behavior change: move `packages/core/src` to four layers (`domain`, `usecases`, `adapters`, `infra`). Public subpaths and their exports are unchanged.
- Switch sandbox `collectGarbage` to expire idle worktrees per `<taskId>` instead of by parent `<workspaceKey>` directory mtime.
- Narrow OpenCode `bash` permissions on `sandbox-sts` coder runs to a default-deny soft guard allowlist plus explicit traversal/PVC/network deny rules (extendable via `SANDBOX_BASH_EXTRA_ALLOW`; documented as accident prevention, not hard isolation).
- Return HTTP `403` with `error.code: "token_limit_reached"` instead of `429` from the orchestrator proxy when a run reaches `maxTokens`, avoiding unnecessary retry backoff in OpenCode / AI SDK; `OpenCodeRunner` reports this as a non-retryable `TokenLimitReached` `ApplicationFailure`.

### Fixed

- Remove unsupported `label` fields from `spec.approval.approve` and `spec.approval.reject` in `examples/backstage/entities.yaml` so Backstage Catalog ingestion accepts the example `TemporalWorkflow` entity.
- Preserve the underlying cause message from wrapped Temporal `ActivityFailure` / `ChildWorkflowFailure` errors in delegation `step.error` and failure reasons (using shared secret redaction and head-tail truncation) instead of recording only `Activity task failed`.
- Report `token_budget_exceeded` (and include it in the delegation summary) when an agent step fails because it reached the delegation token budget, instead of falling through to `step_failed`.
- Create the OpenCode database once when a sandbox starts, before it accepts tasks. Tasks that started at the same time on a new sandbox each tried to create the tables, and some failed with `CREATE TABLE`. A sandbox where OpenCode cannot create its database now exits at startup.
- Store the allowed base commit of a repository bundle in PostgreSQL. The key contained a NUL character, which `jsonb` rejects, so `sourceFor` failed with `22P05` when a run continued a repository workspace from a snapshot. The in-memory store was not affected.
- Run verify commands with `sh -c`, not `sh -lc`, so that they use the `PATH` of the sandbox image, as the agent does. The login shell replaced `PATH`, and a tool that the image adds outside the system directories, for example in a Python virtual environment, was missing only during verification. An image that sets `PATH` in `/etc/profile.d` or `~/.profile` must set it with `ENV` in its Dockerfile. Other variables that these files set, for example `JAVA_HOME`, are no longer set during verification, and `ENV` does not pass them on: set them in the verify command.
- Rewrite a published MCP tool input schema when it contains a reference cycle, so the agent receives a schema with no `$ref`. A nested position is described with a short "Nested value ..." text. Schemas without a cycle are published unchanged, and `tools/call` arguments are still forwarded to the upstream and checked there.
- Keep the longer lease of a delegation when a child workflow that shares its workspace, or a sandbox activity, renews it. The renewal shortened the lease to the normal TTL, so a child that needed more time for its last work could make the delegation lose the workspace and its final snapshot.
- Fail a delegation's `workflow` step when its child ended with `human_answer_timeout`, `stopped` or `revision_limit`. The delegation reported `completed` before.
- Return the signature that Gemini attaches to a tool call through its OpenAI-compatible endpoint. OpenCode dropped it, and Gemini rejects the next request of the same turn without it.
- Save and restore the OpenCode session in workspace snapshots with `opencode export` and `opencode import`. The previous commands do not exist in OpenCode, so every snapshot of a workspace with an agent session failed and the previous snapshot was kept. Large sessions are no longer cut short.
- Bill a delegation agent step only once when a stop, a timeout or a failed tool-call count interrupts the billing. Usage totals were already correct, but `revokeRunKey` and `runToolCallCount` could run twice. Delegations that are already past that point keep the old order (`patched()` marker `delegation-bill-once`).
- Wake the per-user quota workflow when a request arrives right after it finished granting slots, instead of waiting for the next message.
- Allow only repository bundles to skip the readable allowlist. Push, revision count and repository memory always check it.
- Read upstream MCP responses that have no body stream (custom `fetchImpl`) instead of treating them as empty.
- Treat an unknown `decision` in `orchestrator_repo_grants` as `rejected`.
- Reject non-JWT or `sub`-less exchanged Backstage tokens in `deliverDelegationResult` with non-retryable `DelegationOwnerMismatch`.
- Truncate `>200`-character multi-segment reference repository paths in `codeAgentWorkflow` prompt notes (`180` chars + `-<sha256[0..16]>`) using workflow-safe pure-TypeScript SHA-256 to match sandbox reference checkout directories.
- Support multi-segment GitLab subgroup repository paths (`group/subgroup/.../project`) in `.gitlab/code-agent/revise.mjs`.
- Add optional `TOKEN_EXCHANGE_REVOKE_URL` (`tokenExchange.revokeUrl` in Helm chart) and emit `console.warn` diagnostics on startup when a revocation endpoint cannot be derived from a custom `TOKEN_EXCHANGE_TOKEN_URL`, as well as on skipped or failed token revocations without blocking delegation teardown.
- Unify `WorkspaceError` HTTP status mapping across all `/workspaces/:id/*` orchestrator proxy endpoints so unlisted conflict/state error codes (such as `workspace_lost` and `workspace_busy` on `GET /workspaces/:id/snapshots/latest`) consistently return HTTP `409`.
- Match all 10 orchestrator HTTP proxy routes (including `GET /health`, `POST /patches`, and `POST */chat/completions`) against URL `pathname` after stripping query strings.
- Preserve original `.git/index` timestamps when copying temporary index files during `captureGitDiff` so workspace snapshots never drop same-second, same-byte-length tracked file edits.
- Include parsed `opencode run --format json` `error` events along with `stdout` and `stderr` tails when the agent exits non-zero, and include parsed `error` events when it exits `0` without an answer, clamping total length with `truncateHeadTail`.
- Finish a delegation that is cancelled from Temporal while a step runs. Before, its workflow task failed repeatedly with `Unhandled Promise rejection: CancelledFailure`, and the delegation never ended.

## [0.1.1] - 2026-12-16

### Added

- Support OAuth 2.0 `client_credentials` authentication for upstream LLM calls in the orchestrator proxy (`LLM_OAUTH_TOKEN_URL`, `LLM_OAUTH_CLIENT_ID`, `LLM_OAUTH_CLIENT_SECRET`, optional `LLM_OAUTH_SCOPE`, `LLM_OAUTH_AUDIENCE`, `LLM_OAUTH_REFRESH_SKEW_SECONDS`) with in-memory token caching, single-flight deduplication, proactive refresh, and single HTTP 401 cache-invalidation retry — [Configuration reference](./docs/configuration.md).
- Share the orchestrator's `LlmAuthProvider` with `proposeRepoMemory` and add `llm.oauth.*` Helm chart support (orchestrator only; zero credentials injected into sandboxes).

### Fixed

- Force-refresh the user ticket once when RFC 8693 token exchange is rejected with HTTP 400/401 `invalid_grant`, `invalid_token`, or `invalid_request`, immediately marking `reauthRequired` when the user's session was revoked instead of waiting for the next scheduled refresh.

## [0.1.0] - 2026-12-16

See [Upgrading from v0.0.1 to v0.1.0](./docs/upgrading.md) before deploying—register `ApprovalPending` (`Bool`) and `ApprovalGroups` (`KeywordList`) on your Temporal namespace, or set `upsertSearchAttributes: false`.

### Added

- Revise mode for `coder` runs (`targetBranch` fast-forward push to existing `code-agent/*` branches, `maxRevisions` cap, and `MAX_SPEC_CHARS` head/tail spec truncation) — [Revise mode](./docs/revise-and-human-wait.md#revise-mode).
- Stateless MCP Streamable HTTP gateway (`POST /mcp`) on the orchestrator proxy with `none` and `static` upstream authentication, per-action and unverified access lists, call and byte limits, 30-day redacted call logs, and `<untrusted-content>` wrapping — [MCP gateway](./docs/mcp-gateway.md).
- Human wait states for `coder` runs (`verify_failed`, `revision_limit`, and `.code-agent/question.md` `agent_question`) with the `pendingQuestion` query, `humanAnswer` and `stopRun` signals, `ApprovalPending` / `ApprovalGroups` search attributes, and `UPSERT_SEARCH_ATTRIBUTES` toggle — [Human wait](./docs/revise-and-human-wait.md#human-wait).
- Revise-mode CI triggers for GitHub Actions and GitLab CI, plus Backstage `TemporalWorkflow` signal and Approval Drawer definitions — [Triggering revise runs](./docs/revise-and-human-wait.md#triggering-revise-runs).
- OAuth 2.0 user token exchange for MCP upstreams (`TOKEN_EXCHANGE_ENABLED` master switch, encrypted JWE user tickets, wait-loop token refresh, and `ReauthPending` / `reauth` re-login wait) — [Token exchange](./docs/token-exchange.md).
- Per-call human approval for MCP write tools (`writeApproval: "per-call"`, SHA-256 `argsHash` argument binding, and single-use execution) — [Untrusted results and write tools](./docs/mcp-gateway.md#untrusted-results-and-write-tools).
- Cross-repository read-only access (`REPO_ACCESS_ENABLED`, `GIT_WRITABLE_REPOS` / `GIT_READABLE_REPOS` allowlists, `request_repo_access` MCP tool, isolated `<WORKSPACE_ROOT>/refs/...` checkouts, and repository grant/download audit tables) — [Read-only repository access](./docs/repository-access.md).
- Repository memory proposals from finished `coder` runs (`REPO_MEMORY_ENABLED`, `REPO_MEMORY_MODEL`, `.ai-chat/memory/*.md` path-scoped notes, and post-push fast-forward memory commits on `code-agent/*` branches) — [Repository memory](./docs/repository-memory.md).
- Two-stage Backstage user token exchange (`twoStageExchange`, `backstageAuthUrl`) via Backstage's `keycloak-bearer` auth provider (`authorizedParties` and Keycloak self audience mapper) and Backstage Knowledge MCP upstream sample — [Two-stage Backstage token exchange](./docs/token-exchange.md#two-stage-backstage-token-exchange).
- Full environment variable and Helm chart reference, `v0.0.1` → `v0.1.0` upgrade guide, and CI documentation checker — [Configuration reference](./docs/configuration.md) and [Upgrading](./docs/upgrading.md).

## [0.0.1] - 2026-12-14

- Initial release.
