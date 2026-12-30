# How a run works

This page describes one run from start to an answer or a pull request. Read this before the [local quick start](./quick-start.md). Back to the [documentation index](./README.md).

Documentation on `main` covers **v0.2.0+**. If you run `v0.1.x` (which uses `subagentType` instead of `role`), read the documentation at the [`v0.1.1`](https://github.com/kwkevinchan/temporal-code-agent/tree/v0.1.1/docs) tag.

![How a run works](./images/how-it-works.excalidraw.svg)

## Two ways to start a run

Callers start one of two Temporal workflow types. Both run on the orchestrator task queue `code-agent`.

**AI Chat uses the delegation path.** Chat starts `delegationWorkflow`. That workflow runs a plan of steps. A coding or research step is `kind: workflow` and calls `codeAgentWorkflow` through `invokeTarget` (a child workflow on `code-agent`). The parent mints a single-use child grant and, when the user ticket is present, a child-bound ticket. Chat does not dispatch `codeAgentWorkflow` itself.

**CI and the CLI start `codeAgentWorkflow` directly.** [GitHub Actions](../examples/github-action/README.md), [GitLab CI](../.gitlab/code-agent/README.md), and `temporal workflow start --type codeAgentWorkflow` skip `delegationWorkflow`. They pass a JSON object with `role`, `repo`, `baseBranch`, `spec`, and optionally `workspaceKey`.

## Inside `codeAgentWorkflow`

1. **Validate input and the grant.** `readInput` requires `role` (`researcher` or `coder`) and `spec`, and derives an omitted `workspaceKey` from the workflow ID. It also requires `repo` and `baseBranch` unless `workspace.scratch` is `true`. `verifyGrant` then checks `delegation.grant`. With no grant, the run continues only when `ALLOW_UNVERIFIED_RUNS=true`.
2. **Bind a workspace and fetch git.** The orchestrator records a workspace (`ws-<32 hex>`), claims a lease, and clones through the configured Git host. The sandbox never holds git credentials. It downloads a one-branch bundle from the orchestrator proxy with the run key.
3. **Issue a run key.** The orchestrator gives the sandbox a short-lived bearer for `LLM_PUBLIC_URL` (`/v1`) and, when configured, `/mcp`. The sandbox never sees `LLM_API_KEY` or git secrets.
4. **Run OpenCode on a sandbox shard.** The orchestrator picks a live `agent-sandbox-<N>` queue (rendezvous hash on `workspaceKey`, then failover). The sandbox prepares the worktree and runs `researcher` (read-only answer) or `coder` (edit, verify, patch).
5. **Return an answer or open a change.** A `researcher` run returns `summary` (and usage). A `coder` run verifies, then `pushAndOpenPR` writes a `code-agent/*` branch and opens a PR/MR (GitHub App or GitLab) or a compare URL (SSH). Every exit path snapshots the workspace, revokes the run key, and releases the lease inside a non-cancellable cleanup.

A `coder` run can pause for a human (verify failure, revision cap, `.code-agent/question.md`, MCP write approval, or repository access). Those waits upsert Temporal search attributes. See [Revise mode and human wait](./revise-and-human-wait.md).

## Runtime pieces

| Piece | Role |
|---|---|
| Orchestrator worker | Polls `code-agent`, and the sandbox queues on behalf of the sandboxes. Holds LLM, git, and grant secrets. Serves the HTTP proxy. |
| Sandbox worker | Takes the tasks of `agent-sandbox-<pod index>` from the orchestrator. Runs OpenCode. Holds only the token of its shard. |
| Temporal | Records workflow history. Local Compose registers search attributes on the dev server. A cluster namespace needs a manual `search-attribute create` before install. |
| LLM proxy | Orchestrator `:8080`. The sandbox calls `/v1/chat/completions` with the run key. |
| Git host | `GIT_HOST=github`, `gitlab`, or unset (SSH to `git@github.com`). Compose leaves `GIT_HOST` unset. |

Install one Helm release per Temporal namespace. Sandbox queues are always named `agent-sandbox-0`, `agent-sandbox-1`, … in that namespace.

## Glossary

| Term | Meaning |
|---|---|
| **Orchestrator** | Process that holds secrets, verifies grants, clones git, issues run keys, and runs `codeAgentWorkflow` / `delegationWorkflow` / `userQuotaWorkflow` on queue `code-agent`. |
| **Sandbox** | Isolated worker with no keys and no connection to Temporal. One StatefulSet pod serves `agent-sandbox-<N>`. OpenCode runs in a worktree under `/workspace`. |
| **Run key** | Short-lived bearer stored on the orchestrator. The sandbox uses it for the LLM proxy and MCP gateway. Cleanup revokes it. |
| **LLM proxy** | Orchestrator HTTP server (`:8080`). Forwards `/v1/chat/completions` to `LLM_BASE_URL` with the real credential. Enforces the run's token budget. |
| **Grant** | Signed token in `delegation.grant` (Backstage AI Chat HMAC when `ASYNC_TASK_GRANT_SECRET` is set). Replay-protected by `jti`. A local Compose run continues without a grant only when `ALLOW_UNVERIFIED_RUNS=true`. |
| **Workspace** | First-class orchestrator record (`ws-<32 hex>`) with an exclusive lease, optional git checkout, and gzip snapshots. `workspaceKey` is the flock key (for example `demo`). |
| **Search attributes** | Temporal fields upserted while a run waits: `ApprovalPending` (`Bool`), `ApprovalGroups` (`KeywordList`), and `ReauthPending` (`Bool`) when token exchange is on. Register them before `helm install`, or set `upsertSearchAttributes: false`. |
| **Delegation vs direct dispatch** | **Delegation:** AI Chat starts `delegationWorkflow`; a `kind: workflow` step starts `codeAgentWorkflow` as a child. **Direct dispatch:** GitHub Actions, GitLab CI, and `temporal` CLI start `codeAgentWorkflow` on `code-agent` themselves. |

## See also

- [Documentation index](./README.md)
- [Local quick start](./quick-start.md)
- [Delegation and quota workflows](./delegation.md)
- [Architecture](./architecture.md)
