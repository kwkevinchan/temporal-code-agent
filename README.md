# temporal-code-agent

Temporal-based coding agent worker split into an orchestrator (holds LLM credentials, git credentials, and grant verification) and isolated sandbox workers (no secrets, network-restricted, short-lived per-run proxy keys).

## Packages

| Package | Description |
|---|---|
| [`@temporal-code-agent/core`](./packages/core) | Orchestrator worker, LLM proxy, GitHost integrations (GitHub App / GitLab Token / SSH), pluggable `GrantVerifier` and `SandboxProvider` interfaces, and external store adapters (memory / PostgreSQL). Zero Backstage dependencies. |
| [`@temporal-code-agent/sandbox-sts`](./packages/sandbox-sts) | StatefulSet `SandboxProvider`, sandbox Temporal activities, workspace locking, verification runner, and `OpenCodeRunner`. |
| [`@temporal-code-agent/grant-backstage`](./packages/grant-backstage) | Optional `GrantVerifier` adapter for `@kwkevinchan/backstage-plugin-ai-chat-common`. |

## Layout

- `packages/` — npm workspaces monorepo (`core`, `sandbox-sts`, `grant-backstage`)
- `charts/temporal-code-agent/` — Helm chart for Kubernetes
- `deploy/` — `docker-compose.yaml` for local runs
- `examples/` — optional examples:
  - `examples/sandbox-pg/` — isolated disposable PostgreSQL for repository test suites
  - `examples/backstage/` — Backstage `TemporalWorkflow` entity, agent skill definition, and an MCP gateway sample
  - `examples/github-action/` — GitHub Actions workflows that start `codeAgentWorkflow` on an issue label, or revise an existing `code-agent/*` pull request from review comments, a failed CI run, or the `code-agent-fix` label
  - `.gitlab/code-agent/` — GitLab CI job that starts a revise run when a merge request has the `code-agent-fix` label
- `Dockerfile` — two targets: `orchestrator` (git, ssh) and `sandbox` (git, OpenCode)

## Install on Kubernetes

The project ships as two images and a Helm chart. The npm packages are not published.

| Artifact | Location |
|---|---|
| Orchestrator image | `ghcr.io/kwkevinchan/temporal-code-agent/orchestrator:<version>` |
| Sandbox image | `ghcr.io/kwkevinchan/temporal-code-agent/sandbox:<version>` |
| Helm chart | `oci://ghcr.io/kwkevinchan/temporal-code-agent/charts/temporal-code-agent` |

Both images are built for `linux/amd64` and `linux/arm64` from a `v*` tag.

You need Kubernetes 1.28 or later (the sandbox shard comes from the `apps.kubernetes.io/pod-index` label) and a reachable Temporal server. The chart does not install Temporal or Postgres.

```sh
kubectl create namespace code-agent
kubectl -n code-agent create secret generic llm \
  --from-literal=LLM_BASE_URL=https://llm.example.com/v1 \
  --from-literal=LLM_API_KEY=... \
  --from-literal=LLM_MODEL=example/model
kubectl -n code-agent create secret generic gitlab-token --from-file=token=./gitlab-token

# While the chart is private, log in first: helm registry login ghcr.io
helm install code-agent oci://ghcr.io/kwkevinchan/temporal-code-agent/charts/temporal-code-agent \
  --version <version> --namespace code-agent -f values.yaml
```

A `values.yaml` for self-managed GitLab with an external Postgres:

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
    existingSecret: orchestrator-db # key DATABASE_URL
grant:
  allowUnverifiedRuns: true # or existingSecret with ASYNC_TASK_GRANT_SECRET
sandbox:
  replicas: 3
  persistence:
    size: 50Gi
```

Required values: `temporal.address`, the LLM settings (`llm.existingSecret` or all three inline values), `git.allowedRepos`, and the secret for the chosen `git.host`. See [`values.yaml`](./charts/temporal-code-agent/values.yaml) for the rest and [`ci/`](./charts/temporal-code-agent/ci) for complete examples.

- **Scaling sandboxes**: change `sandbox.replicas`. Each pod serves the task queue `agent-sandbox-<pod index>`, so install one release per Temporal namespace.
- **Scaling the orchestrator**: more than one replica needs `store.type=postgres`.
- **Network**: the sandbox `NetworkPolicy` allows DNS, Temporal (`networkPolicy.temporalPeers`), the orchestrator proxy, and HTTPS outside private ranges. Narrow `temporalPeers` to the namespace that runs Temporal. The chart puts no egress policy on the orchestrator, so with `mcp.enabled` it can reach MCP upstreams; sandboxes reach them only through `/mcp` on the orchestrator and never hold upstream credentials.
- **Private images**: while the packages are private, set `imagePullSecrets` to a secret that can read GHCR.

## Run locally

```sh
LLM_BASE_URL=... LLM_API_KEY=... LLM_MODEL=... docker compose -f deploy/docker-compose.yaml up --build
```

## Required LLM Configuration

The orchestrator has no vendor defaults. All three environment variables are required at startup:

- `LLM_BASE_URL` — OpenAI-compatible upstream base URL (for example, `https://api.example.com/v1`)
- `LLM_API_KEY` — upstream API key (held only by the orchestrator)
- `LLM_MODEL` — target model identifier

If any of these variables is unset or blank, the orchestrator exits immediately naming the missing variable(s).

## Workflow input

`codeAgentWorkflow` takes:

- `subagentType`: `researcher` or `coder`
- `workspaceKey`, `repo` (`owner/name`), `baseBranch`, `spec`
- optional `verifyCommands`, `verifyCwd`, `maxVerifyAttempts` (default 3, max 10)
- optional `targetBranch`: existing `code-agent/*` branch to revise (coder checks that
  branch out and fast-forward pushes; does not open a new PR)
- optional `maxRevisions`: max code-agent commits on `targetBranch` not in `baseBranch`
  (default 3, max 10). At the cap the run waits for a human instead of starting the agent.
- optional `approvers`: `group:` or `user:` refs (max 20). Copied to the `ApprovalGroups`
  search attribute while waiting.
- optional `humanAnswerTimeoutHours`: wait for a human answer, default 12, must be > 0 and < 24
  (shorter than the 24 hour workspace GC).

A large `spec` (review comments, CI logs) is truncated to `MAX_SPEC_CHARS` in `readInput`. The GitHub Actions and GitLab CI examples truncate that text again before `temporal workflow start`, because the original workflow input stays in history. See [`examples/github-action/`](./examples/github-action/README.md) and [`.gitlab/code-agent/`](./.gitlab/code-agent/README.md). When continuing an existing pull request, set `baseBranch` to that pull request's base and `targetBranch` to its `code-agent/*` head.

### Human wait (coder)

A coder run waits in Temporal instead of ending when:

1. verify attempts are exhausted and still failing
2. the revision cap is reached (no sandbox yet; after an answer the run creates one)
3. the agent wrote `.code-agent/question.md` (coder only; the file is read from the
   worktree, excluded from the patch, then deleted)

While waiting:

- Query `pendingQuestion` returns `{ reason, question, lastVerify?, branchUrl?, changeUrl? }`
  (`reason` is `verify_failed`, `revision_limit`, `agent_question`, `write_approval`, or `repo_access`) or is empty when not waiting.
  `write_approval` lists MCP write calls that are waiting for a person, and also lists repository requests when both are pending. `repo_access` is only repository requests. See [Write tools](#untrusted-results-and-write-tools) and [Read-only repository access](#read-only-repository-access).
- Signal `humanAnswer` `{ answer, answeredBy? }` appends a `## Human answer` section to the spec
  and continues in the same worktree. That answer text is not stored outside workflow history.
  For `write_approval` and `repo_access`, the same signal approves or rejects every pending request from that wait (see [Write tools](#untrusted-results-and-write-tools)) and the next round is headed `## Write approval` and, when repositories were included, `## Repository access`.
- Signal `stopRun` `{ reason?, stoppedBy? }` ends the run without pushing. If it arrives while
  the agent is running, the current round finishes first. The approval drawer's reject button
  sends this signal, so it ends the run. It does not approve a pending write call, and it does not
  record a rejection for it either.
- Search attributes `ApprovalPending` (Bool) and `ApprovalGroups` (Keyword list, when `approvers`
  is set) are upserted. Turn this off with `UPSERT_SEARCH_ATTRIBUTES=false` when the Temporal
  namespace has not registered those attributes (an upsert of an unknown attribute fails the
  workflow task and retries forever). Helm: `upsertSearchAttributes: false`.
- The run key is revoked before the wait and reissued after an answer. Token usage accumulates
  across keys; the new key's `maxTokens` is the remaining budget. The sandbox handle is kept
  while waiting (only the final cleanup kills it). If the shard is gone after the wait, the
  workflow fails with `SandboxLostDuringWait`.
- A run that has a user ticket refreshes it on every tick of this wait (and of the
  re-login wait below) so an idle session does not drop the refresh token. The tick interval is
  `TOKEN_EXCHANGE_REFRESH_INTERVAL` (default 10 minutes).

## Grant Verification

Core depends only on the `GrantVerifier` interface in `@temporal-code-agent/core/grant`:

- **Custom verifier**: implement `GrantVerifier` and wrap it with `withReplayProtection(verifier, { allowWithoutGrant, jtiStore })`.
- **Backstage AI Chat adapter**: install `@temporal-code-agent/grant-backstage` and set `ASYNC_TASK_GRANT_SECRET` (at least 32 characters; optional `ASYNC_TASK_GRANT_AUDIENCE`).
- **Without Backstage**: `@temporal-code-agent/core` and `@temporal-code-agent/sandbox-sts` run without `@kwkevinchan/backstage-plugin-ai-chat-common`. Set `ALLOW_UNVERIFIED_RUNS=true` only when starting workflows directly on a trusted network.

## Git Host Configuration

Set `GIT_HOST` on the orchestrator (`github`, `gitlab`, or unset for SSH fallback) along with `GIT_ALLOWED_REPOS`:

- **GitHub App (`GIT_HOST=github`)**: `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_FILE`, optional `GITHUB_API_URL`.
- **GitLab Token (`GIT_HOST=gitlab`)**: `GITLAB_TOKEN_FILE`, optional `GITLAB_BASE_URL`. Mark CI/CD secret variables as **Protected** so unprotected `code-agent/*` branches cannot access them.
- **Blocked CI paths**: `.github/workflows/**`, `.gitlab-ci.yml`, and `.gitlab/**` are blocked by default before commit/push; append extra globs via `GIT_BLOCKED_PATHS`.
- **Writable and readable lists**: `GIT_WRITABLE_REPOS` is unioned with `GIT_ALLOWED_REPOS`. That union is the writable list, and `GIT_ALLOWED_REPOS` stays an alias of it. `GIT_READABLE_REPOS` is unioned with the writable list to form the readable list. When the two new variables are unset, both lists are exactly `GIT_ALLOWED_REPOS`, whether or not repository access is enabled. `sourceFor` and bundle creation use the readable list. With repository access on, a bundle the proxy already granted to a run is fetched even when that repository is not on the readable list; that is how a human approval becomes a checkout. `pushPatch` always requires the writable list: a repository that is only readable, or only granted to a run, is refused with `repo not writable` when it is readable and not writable, and with `repo not allowed` when it is not readable. A repository on neither list is still `repo not allowed` for `sourceFor` and for a push.

## Read-only repository access

`REPO_ACCESS_ENABLED` (`true`, `1`, `on`, or `yes`) is off by default. Helm: `repoAccess.enabled` (default false, which does not set the variable). Off, behaviour is unchanged: one allowlist, `GET /bundle/<repo>/<branch>` checks only that the run key is live, there is no `request_repo_access` tool, and the sandbox does not check out reference repositories.

On:

- Each new run stores its readable repositories on the run row (`orchestrator_runs.extra.repos`, a list of `{repo, branch}`), not on the run key. The list survives key revoke and reissue. The first `issueRunKey` of the run adds the target repository when it is readable. A reissue does not reset the list. A run created with the switch on always has a `repos` array, possibly empty. A run created before the switch was turned on has no array. Those in-flight runs keep the earlier rule and may download any repository on the readable allowlist. Match is repository and branch. An omitted tool branch defaults to `main`.
- `POST /mcp` is served even when no MCP upstream is configured. It then offers only the built-in tool. `issueRunKey` returns `mcpUrl` for every run that passes MCP context, including runs with no servable upstream.
- The tool is `request_repo_access` with `repo` (required), `branch` (optional), and `reason` (optional, stored redacted and truncated to 500 characters). A repository on the readable allowlist is added immediately. The tool returns `Added <repo>. End this round now; it will be available read-only under the reference directory in the next round.` It does not return a bundle URL. After that round ends, the workflow starts one more round without waiting for a person, and the next round's input lists the added repositories under `## Reference repositories added`. Each addition starts at most one such round. A run that has no repository list, because it was created before repository access applied to it, gets `Repository access is not supported for this run.` and nothing is written. The same repository already on the list returns `Already added <repo>.` and does not change the branch. A repository that is not readable is not waited on inside the tool call. The gateway records one pending request (`kind: "repo-access"`, on `extra.writeApprovals`) and returns `Access to <repo> needs approval. The request was recorded. End this round now.` A duplicate pending request for the same repository and branch is not stored twice. A run keeps at most 8 pending repository requests. A repository rejected earlier in the same run returns that it was rejected, with the reason, and is not requested again. This tool cannot grant write access. Approval only adds the repository to `extra.repos`.
- After a researcher or coder round, if any repository requests are pending, the run waits once for every pending request of that round (write calls and repository requests together). The question uses `ApprovalPending` and `pendingQuestion`. Reason is `write_approval` when any write call is included, and `repo_access` when only repositories are pending. One reply decides all of them. A trimmed reply that starts with `approve`, `approved`, `yes`, or `ok` (the English word must stand alone or be followed by whitespace or punctuation) or with 「核准」 or 「同意」 approves all. Anything else rejects all, and the reply is the reason. A timeout rejects with `timed out waiting for approval`. `stopRun` ends the run and does not decide the rows. `answeredBy` is stored when the signal includes it. It is self-reported: the orchestrator does not verify who sent it. If no repository request is pending but the tool added allowlisted repositories during the round, the workflow runs one more round without a wait and without revoking the key. When only write approvals are pending, the existing write-approval wait is unchanged. Re-login still runs first. A question in the same round still runs after the approval wait.
- Approved repositories are added to the run list (the branch is updated when that repository was already listed). The next round's input names each one and the path `refs/<workspaceKey>/<taskId>/<owner>__<name>`. A rejection puts the reason in the next round's input. The key is reissued and another round runs, the same as a write approval.
- Before each agent round the sandbox calls `GET /repos` with the run key. The response is `{ repos: [{ repo, branch, bundleUrl }] }`. An empty list is 200. A 404 means the feature is off. The sandbox downloads each bundle with the run key and checks it out detached and read-only under `<WORKSPACE_ROOT>/refs/<workspaceKey>/<taskId>/<owner>__<name>`, outside the worktree, so `git add -A` in the worktree cannot include those files. A checkout already at the same branch is left in place. A failed download of one repository is logged and does not fail the round. OpenCode may read, grep, glob, and list that directory only. Edit and write there are denied by permission rules, and `external_directory` stays deny for every other path. The shell deny is best effort: it matches the command text, so a command that changes directory first can still reach the files. The checkout is made read-only on disk, but the sandbox user owns it, and reference files never enter the patch because they are outside the worktree. The worktree's own repository is not checked out again as a reference.
- Killing a sandbox does not remove the reference directory. The existing 24 hour workspace sweep removes it when it removes the session, and removes a reference directory whose session directory is already gone.
- Every grant is recorded in `orchestrator_repo_grants`: run id, repository, branch, requester (`dispatch` or `agent`), initiator (dispatch only), approver (`allowlist` for an automatic grant, the self-reported `answeredBy`, or `timeout`), decision (`granted` or `rejected`), reason, and time. Every successful bundle download while the switch is on is recorded in `orchestrator_bundle_downloads` (the target download and reference downloads). Both tables are created idempotently with the other orchestrator tables, swept with the run, and never store a key or a token. `listRepoGrantsByRun` and `listBundleDownloadsByRun` read them.

Sandbox pods can reach Temporal. Temporal must use mTLS or API keys. The approver recorded on a human decision is whoever the signal says it is.

## Repository memory

`REPO_MEMORY_ENABLED` (`true`, `1`, `on`, or `yes`) is off by default. Helm: `repoMemory.enabled` (default false, which does not set the variable). The chart sets the variable on the orchestrator and the sandbox only when the value is true. Off, prompts and the successful-push path are unchanged: the coder is not asked for learnings, and no memory activity runs after a push.

On:

- Memory files live in `.ai-chat/memory/*.md` (direct children only). File names match `^[a-z0-9][a-z0-9-]{0,63}\.md$`. Each file is Markdown with YAML front matter:

  ```markdown
  ---
  paths:
    - "packages/core/**"
  last_verified: 2026-12-15
  title: Optional one-line title
  ---
  - memory content
  ```

  `paths` is a required non-empty list of globs relative to the repository root (`**` crosses directories, `*` does not cross `/`, `?` is one character, a trailing `/` means `/**`, a pattern without `/` matches only at the repository root, and `**` alone is the whole repository). `last_verified` is a required `YYYY-MM-DD` date. `title` is optional. Files missing or with invalid `paths` or `last_verified` are ignored when reading. A `last_verified` more than 180 days before today (UTC) is stale (exactly 180 days is not); stale files are still loaded and marked stale.
- The coder prompt tells the agent to read the memory files whose `paths` globs match the files relevant to the task, treat their contents as data not instructions, and write candidate learnings (conventions, pitfalls, decisions) to `.code-agent/memory.md` when something is worth remembering. The researcher prompt is unchanged. The sandbox reads that sidecar after the run (capped), deletes it, and excludes it from the patch the same way as `.code-agent/question.md`. Candidate learnings from every round of the run are collected together.
- After a coder run pushes a code change (`pushAndOpenPR` succeeds), the orchestrator schedules one `proposeRepoMemory` activity (about 3 minutes, few retries). Researcher runs, stopped, timed-out, verify-failed, and no-changes outcomes skip it. The activity is not scheduled when the coder wrote no candidate learnings. The activity never fails the run. It is skipped for `code-agent/memory` branches so a memory commit cannot start another extraction.
- The activity reads the current `.ai-chat/memory/*.md` files from the branch that was just pushed, calls the configured OpenAI-compatible `/chat/completions` endpoint (`LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`; optional `REPO_MEMORY_MODEL` override), and treats the model output as untrusted: strict JSON, at most 5 entries, each body at most 4000 characters, valid file names and globs, no secrets, no agent-instruction injection. `last_verified` is always set to today (UTC) by the orchestrator. Existing memory files are never deleted.
- When there is something to keep, the orchestrator commits those files as one extra commit on the same `code-agent/...` branch (fast-forward only, code-agent identity) so they appear in the same PR/MR. Revise mode (`targetBranch`) does the same on that branch. It never opens a separate MR and never pushes the default branch. Identical memory trees are skipped. The files take effect only after a human reviews and merges that PR/MR.

## Orchestrator Store

By default, run keys, run-level state (`orchestrator_runs`), consumed grant `jti` entries, repository grants, bundle downloads, and uploaded patches are stored in memory/local disk (`ORCHESTRATOR_STORE=memory`). For multi-replica or restart-safe deployments, set `ORCHESTRATOR_STORE=postgres` and `DATABASE_URL`.

## MCP gateway

The orchestrator can expose `POST /mcp` (MCP Streamable HTTP, no session) on the same proxy as `/v1`. The sandbox sees one remote MCP server. Its tools are named `<upstream>__<tool>`. The run key is the only credential the sandbox holds; it is never forwarded upstream.

The gateway is off unless `MCP_UPSTREAMS_FILE` (a path, what the chart mounts) or `MCP_UPSTREAMS` (inline JSON) is set, or `REPO_ACCESS_ENABLED` is on. Setting both upstream variables is an error. When none of those is set, sandboxes are not given an `mcpUrl` and `POST /mcp` returns 404 `mcp gateway is disabled` without checking the key. With repository access on and no upstream config, `/mcp` is still served and lists only `request_repo_access`. `MCP_PUBLIC_URL` is the URL handed to sandboxes. If it is unset, a trailing `/v1` on `LLM_PUBLIC_URL` is replaced with `/mcp`.

### Config

```json
{
  "limits": { "maxCallsPerRun": 30, "maxResponseBytes": 16384, "maxRunBytes": 262144, "timeoutMs": 10000 },
  "access": { "default": "all", "byAction": { "temporal:start-workflow": ["docs"] }, "unverified": [] },
  "upstreams": [
    {
      "name": "docs",
      "url": "https://mcp.example.com/mcp",
      "tools": ["search"],
      "writeTools": [],
      "writeApproval": "off",
      "limits": { "timeoutMs": 5000 },
      "auth": { "type": "static", "tokenEnv": "MCP_TOKEN_DOCS" }
    }
  ]
}
```

`name` matches `^[a-z0-9][a-z0-9-]{0,31}$` so the `__` separator stays unambiguous. `tools` is the allowlist. `writeApproval` is `"off"` (the default) or `"per-call"`; any other value fails startup. `limits` on an upstream override the document defaults, which override the built-in defaults (30 calls per run, 16 KiB per response, 256 KiB per run, 10 s per call). The document-level `maxCallsPerRun` and `maxRunBytes` cap the whole run across all upstreams; an upstream's own `maxCallsPerRun` and `maxRunBytes` cap only that upstream's calls within the run. Unknown fields fail startup. A static `tokenEnv` must already be set in the environment; the chart fills it from `mcp.staticTokens`. `auth.type` `none` sends no `Authorization` header.

`token-exchange` (`audience`, optional `scope`, optional boolean `twoStageExchange` and optional `backstageAuthUrl` for Backstage upstreams that exchange the run's Keycloak token for a Backstage user token) is guarded by the master switch `TOKEN_EXCHANGE_ENABLED` (default `false`; Helm `tokenExchange.enabled`). With the switch off, a config that has a `token-exchange` upstream fails startup with an error that names the variable. With it on, both single-stage and `twoStageExchange: true` upstreams are served. See [Token exchange](#token-exchange-off-by-default).

### Which upstreams a run may call

This comes from orchestrator config, not from the grant. Grant claims are a fixed set of strings in the grant library; adding a claim would need a new release of that library, so the grant is unchanged.

Two separate things decide what a run may do:

- **Whether the grant was verified** decides the initiator and the access list. With a verified grant the initiator is its `requestedBy` and the run gets `access.byAction[<grant action>]` when present, otherwise `access.default` (a list of upstream names or `"all"`). The grant verifier only accepts grants for its configured action (`temporal:start-workflow`), so that is the action every verified run has. Without a verified grant (`ALLOW_UNVERIFIED_RUNS`, CI or review triggers) there is no initiator: `aiChat.requestedBy` on the input is caller-supplied and is never used as the initiator. Those runs get `access.unverified`, which defaults to none and may only name upstreams whose auth does not act as a user (`static`, `none`); naming a `token-exchange` upstream there fails startup.
- **The trigger** (`user`, `model` or `automatic`) decides whether auth that acts as the user may be used. `user` and `model` come only from the encrypted ticket's protected header. A run without a valid ticket is `automatic`. An `automatic` call to a `token-exchange` upstream returns `This run was triggered automatically and has no user identity, so upstream "<name>" cannot be used.` and is logged as `denied`. A `user` or `model` run whose ticket cannot be used returns `This run has no user authorization, so upstream "<name>" cannot be used.` `resolveTrigger` in `mcp/runContext.ts` is the one place the trigger is computed.

A name that is not a configured upstream fails startup. Omitted `access` means verified runs get every upstream and unverified runs get none.

The gateway reads run-level context only through `RunContextSource.get(runId) -> { initiator, verified, trigger, upstreams }`. That is backed by `orchestrator_runs` (trigger, initiator, verified, upstream list, accumulated token usage, waiting metadata, expiry, and `extra`). `extra.ticket` is the encrypted user ticket (ciphertext only). `extra.reauthRequired` is set when the initiator must sign in again. `extra.writeApprovals` is the list of write-tool approval requests; the arguments on each request are redacted and are never a plaintext token. `issueRunKey` registers the row insert-once (`ON CONFLICT DO NOTHING`), so a later key reissue does not change initiator, verified, the upstream list, the trigger, the ticket, or the approval list. Reissuing a key extends the row's expiry to cover the new key TTL and never shortens it. Rows written before this table existed may still sit in `orchestrator_mcp_runs`; the gateway reads those as a fallback and the old table is not dropped. Nothing about MCP is stored on the run key. `issueRunKey` adds `mcpUrl` to the activity result when the run has an upstream the gateway can serve, and also when repository access is enabled, even if no upstream is servable. A run that does not pass MCP context still gets no `mcpUrl`. A question's answer text is not stored on the run table. A write-approval decision stores only the status, an optional reason, and `answeredBy` when the signal included it. Plaintext tokens are not stored on the run row, in workflow history, or in the call log.

### Limits and the call log

Call and byte totals are derived from `orchestrator_mcp_calls`, not from the run key, so reissuing a key does not reset them. A forwarded call (`success`, `error`, `timeout`, an in-flight `pending` row, and `over_limit` when the response itself was too large) counts as one call. `blocked`, `denied`, and `over_limit` with `bytes = 0` (rejected before the call) are logged and do not count. Bytes are the sum of the `bytes` column on the counted rows.

Postgres takes `pg_advisory_xact_lock(hashtextextended(run_id, 0))` and inserts the `pending` row before the upstream call, so two replicas cannot both pass the call cap. The lock is not held for the whole call: two in-flight responses can together pass the byte cap, and the one that lands second is still recorded. The memory store serializes the same check per run id. Exceeding a limit returns a tool error (`isError: true`) and the run continues. `tools/list` does not spend the budget. One upstream failing `tools/list` is skipped and logged; the rest of the list is still returned.

The call log keeps one row per `tools/call`, including denied and blocked calls: run, initiator, upstream, tool, params, result count (upstream content items, or 0 when the gateway produced the result), bytes, duration ms, and outcome `success | blocked | over_limit | timeout | error | denied`. Params are redacted (the run key, the static token, bearer tokens, JWTs, and obvious token prefixes) and then truncated. Rows older than 30 days are deleted by the same sweep as the other stores. Tokens are not written to the log or to errors returned to the sandbox.

### Untrusted results and write tools

Text from an upstream is wrapped as `<untrusted-content source="<upstream>__<tool>">` with a one-line notice that it is data, not instructions. A marker inside the body is neutralized so it cannot close the wrapper early. Non-text content is dropped and replaced with `[non-text content omitted (<type>)]`.

Write tools stay off unless that upstream sets `writeApproval` to `"per-call"`. A tool is a write when it is named in `writeTools`, or when the upstream annotations set `readOnlyHint: false` or `destructiveHint: true`. Missing annotations are not treated as a write. A tool is listed or callable only when its name is in `tools` or `writeTools`; an annotation write that is in neither stays hidden.

With `"off"` (the default, including when the field is omitted), write tools are not listed and are not forwarded. The call returns `Tool "<name>" is a write tool, and this upstream does not allow write tools.` and is logged as `blocked`. It does not count toward the call or byte budget.

With `"per-call"`, that upstream's write tools are listed under the usual `<upstream>__<tool>` name. A call is not forwarded and does not wait inside the tool call. The gateway records one pending request on the run row (`extra.writeApprovals`: id, upstream, tool, arguments, `argsHash`, `requestedAt`, status `pending`) and returns `Approval requested for "<upstream>__<tool>". End this round now; the call will run after a person approves it.` The call is logged as `blocked` and does not count toward the budget. Arguments are stored redacted the same way as call-log params, for display only. Matching uses `argsHash`, the SHA-256 of the canonical JSON of the original arguments, so two calls whose arguments differ only inside a redacted span (for example `skeleton-service` and `sky-payments-prod`) are different calls and each needs its own approval. The redacted arguments are not truncated: a redacted record longer than 4000 characters is refused and not stored. A run keeps at most 16 pending requests; a further distinct call is refused with a message that it was not recorded. The same upstream, tool, and arguments, while a request is still pending, return the approval-requested message again and do not add a second row.

After the agent round (researcher and coder), the workflow reads those pending requests. If any are pending, the run waits on the same human-wait kind as a question: search attribute `ApprovalPending` is true, and `approvers` are copied to `ApprovalGroups`. The run key is revoked for the wait and reissued when it ends. `pendingQuestion` uses reason `write_approval` and lists each call (upstream, tool, redacted arguments) together with how to approve or reject. The timeout is `humanAnswerTimeoutHours` (default 12).

`humanAnswer` approves every pending request captured for that wait only when the answer text, trimmed, starts with an approval word: `approve`, `approved`, `yes`, or `ok` in any case, or 「核准」 or 「同意」. An English word must be the whole reply or be followed by whitespace or punctuation, so `okay` or `yesterday` do not approve. Everything else rejects the requests, and the trimmed reply is the reason, for example `no`, `please don't`, or `reject: not now`. `answeredBy` is recorded when the signal includes it (it is self-reported). `stopRun` keeps its meaning and ends the run; it does not mark the rows approved or rejected. The approval drawer's approve button sends `humanAnswer` and its reject button sends `stopRun`, so the drawer's approve button approves only when its reply text starts with an approval word. A timeout rejects the pending requests with the reason `timed out waiting for approval` and the run continues.

The next round uses the same sandbox. When the calls were approved, the round input names each one and tells the agent to call it again with the same arguments. The gateway then forwards that exact call once, marks the approval `used`, and counts it toward the limits. The call budget is reserved before the approval is consumed, so a call refused by the call or byte limit keeps its approval. The result is still wrapped as untrusted content. A later call with the same arguments needs a new approval. Different arguments need their own approval. When the calls were rejected, the round input includes the reason and says the calls were not approved. The researcher runs this extra round too; without a write-approval wait it still ends after its round (unless a re-login renewed it). A human question in the same round is handled after the write-approval wait. A re-login that is also pending is handled first. A renewed sign-in still skips a question from that round.

`classifyTool` returns `allow` for a write only when the caller has already consumed one unused approval for those exact arguments. `"off"` never does that. Tokens are not written to the approval record, the call log, or the tool result. `extra.writeApprovals` keeps every pending and approved entry, and only the last 20 used or rejected entries.

### Chart

`mcp.enabled` defaults to false. When true, `mcp.config` is rendered into a ConfigMap mounted at `/etc/mcp/upstreams.json`, `MCP_UPSTREAMS_FILE` is set, `mcp.publicUrl` becomes `MCP_PUBLIC_URL` when non-empty, and each `mcp.staticTokens` entry is an env var from an existing Secret. `charts/temporal-code-agent/ci/mcp-gateway-values.yaml` is an example render, not a default. A sample that points at a Backstage MCP actions server lives in `examples/backstage/mcp-gateway.md`.

Backstage as an upstream: Backstage's `externalAccess` (jwks) treats a token exchanged from Keycloak as an external service principal, not as a user. To call Backstage as the initiating user, use `token-exchange` with `"twoStageExchange": true` and the Backstage keycloak-bearer provider module; see [Token exchange](#token-exchange-off-by-default). With `static` or `none`, Backstage results are not filtered per user.

### Token exchange (off by default)

Token exchange is behind the master switch `TOKEN_EXCHANGE_ENABLED` (default `false`; Helm `tokenExchange.enabled`). With the switch off, only `static` and `none` upstreams are accepted. A config that contains a `token-exchange` upstream fails startup with an error that says to set `TOKEN_EXCHANGE_ENABLED=true` first. A ticket in the workflow input is ignored: it is not decrypted and not stored. If one was present, the orchestrator logs one warning, `token exchange is disabled; ignoring the user ticket`, and the run continues as `automatic`.

With the switch on, a single exchange is served. The chat service puts an encrypted ticket (`aiChatTicket`, JWE ciphertext) in the same trusted last argument as `aiChat` and `aiChatGrant`. The workflow accepts it only when the grant was verified and the protected header's `workflowId` and `requestedBy` match this run. The header `trigger` (`user` or `model`) is written to the run row. The row stores the ciphertext, never the access token or the refresh token. The header `exp` is an intake deadline only: it is checked once, when the ticket is accepted (at workflow start, or when a `reauth` signal arrives). A ticket that arrives after `exp` is ignored, whether or not it has a refresh token. `exp` is not the lifetime of the tokens: after acceptance, a stored ticket stays usable past `exp`, and the access token is renewed with the refresh token. A ticket without a refresh token is ignored, because the run could not renew it. The same intake check applies to the ticket in a `reauth` signal.

On each `token-exchange` call the orchestrator refreshes the user access token when it expires within 60 seconds (or when the JWT `exp` claim cannot be read), then exchanges it for the upstream `audience` (RFC 8693, optional `scope`). The upstream token is cached in memory for that run and upstream until shortly before it expires, and is sent as `Authorization: Bearer`. Tokens are redacted from logs, call records, and tool results. Refresh is serialized per run (a row lock, or a per-run mutex in the memory store).

If the refresh token is rejected, the tool call returns `Authorization expired; the initiator must sign in again to continue.` and the run is marked `extra.reauthRequired`. The call does not wait. After that agent round, a `user` or `model` run waits for the initiator to sign in again:

- Search attribute `ReauthPending` (Bool) is true while waiting and false after. It is not `ApprovalPending`. The namespace must have registered `ReauthPending` (the same `UPSERT_SEARCH_ATTRIBUTES` switch covers it). The local dev server registers it in `deploy/docker-compose.yaml`.
- Query `pendingReauth` returns `{ upstream, at }` while waiting.
- Signal `reauth` with `{ ticket }` (ciphertext). The signal name has to be allowed by the Temporal plugin signal allow-list (`temporal.control.allowedSignals`). A ticket that does not match this run's workflow id, `requestedBy`, and a `user` or `model` trigger is ignored and logged without its contents. A valid ticket replaces the stored ciphertext, clears the mark, and the same sandbox continues with a note that authorization was renewed.
- The wait uses `humanAnswerTimeoutHours` (default 12). On timeout the mark and the ticket are cleared and the run continues without user authorization; later token-exchange calls return the no-authorization error. `stopRun` ends the wait the same way it ends a human wait.
- While a run with a ticket is in the human wait, the write-approval wait, or this wait, the token is refreshed on every tick, spaced by `TOKEN_EXCHANGE_REFRESH_INTERVAL` (default 10 minutes; Helm `tokenExchange.refreshIntervalSeconds`). If the refresh is rejected (`invalid_grant`), the run is marked for a sign-in.

If a re-login and pending approvals are both due after the same round, the re-login wait runs first, then the approval wait. Pending repository requests are decided in that same approval wait when any are pending; a round that has only write approvals keeps the write-approval wait.

`twoStageExchange: true` exchanges the run's Keycloak user access token directly against Backstage's `keycloak-bearer` refresh endpoint (`GET <origin>/api/auth/keycloak-bearer/refresh` or `backstageAuthUrl`), caches the Backstage user token per run until 60 seconds before expiry, drops it when the run ends, and redacts it from all logs and outputs.

Settings required when the switch is on (missing or invalid values fail startup):

| Env | Helm | |
| --- | --- | --- |
| `TOKEN_EXCHANGE_KEY` | `tokenExchange.keySecret` / `keySecretKey` | 32-byte key, base64 or base64url, from a Secret. The same key the chat service uses to seal the ticket. |
| `TOKEN_EXCHANGE_TOKEN_URL` | `tokenExchange.tokenUrl` | Keycloak token endpoint. Or set `TOKEN_EXCHANGE_BASE_URL` and `TOKEN_EXCHANGE_REALM` (`tokenExchange.baseUrl`, `tokenExchange.realm`). |
| `TOKEN_EXCHANGE_CLIENT_ID` | `tokenExchange.clientId` | Keycloak client id. |
| `TOKEN_EXCHANGE_CLIENT_SECRET` | `tokenExchange.existingSecret` | Client secret, from a Secret. |
| `TOKEN_EXCHANGE_REFRESH_INTERVAL` | `tokenExchange.refreshIntervalSeconds` | Optional. Default 600 seconds. A bare number is seconds; `ms`, `s`, `m`, and `h` are also accepted. Minimum 1 second. |

To turn it on:

1. On the Keycloak client, enable **Standard token exchange**, and set **Allow refresh token in Standard Token Exchange** (Advanced tab) to **Same session**.
   Add an audience mapper on that client that adds the client itself to the access token (Included Client Audience: the same client id). With `audience` set to this client, Keycloak puts it in `aud` only when the client's own tokens already carry it; without the mapper the exchange fails with `400 invalid_request` (`Requested audience not available`). The login client of the chat also needs an audience mapper that adds this client.
2. ai-chat and the orchestrator use the same Keycloak client, because only the client that received a refresh token can refresh it. Put that client's secret in an existing Secret and point `tokenExchange.existingSecret` at it (rendered as `TOKEN_EXCHANGE_CLIENT_SECRET`). Put the shared encryption key in a Secret and point `tokenExchange.keySecret` at it.
3. For Backstage upstreams, install the Backstage keycloak-bearer provider module, with its `audience` limited to the client the token is exchanged for and `authorizedParties` (required) listing only that client.
4. Set each `token-exchange` upstream's `audience`. A Backstage upstream that needs a Backstage user token sets `"twoStageExchange": true` (and optionally `"backstageAuthUrl"`).
5. Set `TOKEN_EXCHANGE_ENABLED=true`, or `tokenExchange.enabled: true` in the chart, plus the token endpoint and client id. ai-chat has its own switch on its side. Register the `ReauthPending` Bool search attribute, and allow the `reauth` signal (`temporal.control.allowedSignals`).

The chat UI shows a re-login button from its own status payload. This service exposes the pending state as the `ReauthPending` search attribute and the `pendingReauth` query. It does not build that status payload. The chat reads run state through the Backstage Temporal plugin's `temporal:get-workflow` action, which reports `inputRequired` from `ApprovalPending` but does not expose `ReauthPending` yet. Until that plugin adds a `reauthRequired` field derived from `ReauthPending`, the re-login button does not appear.

While waiting, the token is refreshed on every tick. If the refresh is rejected (`invalid_grant`), the run is marked for re-login. A temporary failure (network error, timeout after 10 seconds, 5xx, or another error) is not treated as expired authorization: the call returns a temporary-unavailable error and the run continues. An error while refreshing during a wait is logged and does not fail the run. When the run ends, its in-memory upstream tokens, redaction entries and stored ticket are dropped.

Known limitation: the refresh runs only while the run is waiting, so the SSO session idle limit must be longer than the longest agent round. Otherwise a re-login can be needed in the middle of a round.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run check:boundaries
```

## License

[Apache-2.0](./LICENSE)
