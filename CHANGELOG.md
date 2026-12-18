# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Changed

- Return HTTP `403` with `error.code: "token_limit_reached"` instead of `429` from the orchestrator proxy when a run reaches `maxTokens`, avoiding unnecessary retry backoff in OpenCode / AI SDK; `OpenCodeRunner` reports this as a non-retryable `TokenLimitReached` `ApplicationFailure`.

### Fixed

- Include parsed `opencode run --format json` `error` events along with `stdout` and `stderr` tails when the agent exits non-zero, and include parsed `error` events when it exits `0` without an answer, clamping total length with `truncateHeadTail`.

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
