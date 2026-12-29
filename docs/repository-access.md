# Read-Only Repository Access

`temporal-code-agent` separates repositories the orchestrator may **push** from repositories it may only **read**, and optionally lets an agent run inspect additional reference repositories read-only during a task (`REPO_ACCESS_ENABLED`).

## Repository allowlists (`GIT_ALLOWED_REPOS`, `GIT_WRITABLE_REPOS`, `GIT_READABLE_REPOS`)

Three comma-separated orchestrator environment variables define two effective lists:

| Effective list | Definition | Helm chart values | Used for |
|---|---|---|---|
| **Writable list** | `GIT_WRITABLE_REPOS` ∪ `GIT_ALLOWED_REPOS` | `git.writableRepos` ∪ `git.allowedRepos` | `pushPatch` (`coder` branch pushes and PR/MR creation). `GIT_ALLOWED_REPOS` remains a full alias unioned into the writable list. |
| **Readable list** | `GIT_READABLE_REPOS` ∪ **Writable list** | `git.readableRepos` ∪ **Writable list** | `sourceFor` (target repository checkout), `GET /bundle/<repo>/<branch>`, and automatic `request_repo_access` grants. |

Key rules:

- When `GIT_WRITABLE_REPOS` and `GIT_READABLE_REPOS` are both unset, the writable list and readable list are both identical to `GIT_ALLOWED_REPOS` (whether `REPO_ACCESS_ENABLED` is on or off).
- Wildcard matching rules: entries in `GIT_ALLOWED_REPOS`, `GIT_WRITABLE_REPOS`, and `GIT_READABLE_REPOS` support exact paths (`owner/name`, `corp/sub/repo`), single-level wildcards (`owner/*`), and recursive group wildcards (`corp/platform/**`). Bare wildcards (`*`, `**`, `/*`, `/**`), empty prefixes, and middle or partial wildcards (`a/*/b`, `org/app-*`) are rejected.
- A `researcher` run can target any repository on the readable list, whereas a `coder` push always checks the writable list:
  - Pushing to a repository that is on the readable list (or granted read-only to a run) but **not** on the writable list fails with `repo not writable`.
  - Accessing or pushing to a repository on neither list fails with `repo not allowed`—except when `REPO_ACCESS_ENABLED=true` and a human explicitly approves a `request_repo_access` request for that run, which authorizes `GET /bundle` for that run only while still forbidding `pushPatch`.

## Enabling cross-repository read access (`REPO_ACCESS_ENABLED`)

`REPO_ACCESS_ENABLED` (`true`, `1`, `on`, or `yes`, case-insensitive) is **off by default** (Helm: `repoAccess.enabled: false`, which omits the variable).

- **When off**: behavior is unchanged—`GET /bundle/<repo>/<branch>` checks only that the run key is valid and the repository is on the readable list (optional `?baseCommit=<40-hex-sha>` is validated fail-closed to ensure the run already registered that commit via `sourceFor`, returning `403` otherwise), `GET /repos` returns `404`, `request_repo_access` is not exposed, and sandboxes do not check out reference repositories.
- **When on**:
  - Each newly started run stores its granted `{ repo, branch }` entries on `orchestrator_runs.extra.repos` (not on the short-lived run key, so the list survives key revocation and reissue). The first `issueRunKey` seeds `extra.repos` with the workflow's target repository when it is readable.
  - In-flight runs started before `REPO_ACCESS_ENABLED` was turned on have no `extra.repos` array; they retain the earlier rule for `GET /bundle` (any repository on the readable allowlist) and receive `Repository access is not supported for this run.` if `request_repo_access` is called.
  - `POST /mcp` is served on the orchestrator proxy even when no external MCP upstreams are configured, exposing the built-in `request_repo_access` tool (`OpenCode` sees it as `code-agent_request_repo_access`)—as well as when a run exposes delegation built-in tools such as `delegation_add_step`.

## Requesting and approving a reference repository (`request_repo_access`)

During a `researcher` or `coder` round, the agent can call `request_repo_access` with:

- `repo` (required): `owner/name`
- `branch` (optional): branch to check out; defaults to `main` when omitted
- `reason` (optional): redacted and truncated to `500` characters for audit and approval display

The tool never blocks inside the HTTP call and never returns a raw bundle URL. What happens next depends on whether `repo` is on the readable allowlist:

### 1. Repository is on the readable allowlist (automatic grant)

- The gateway immediately appends `{ repo, branch }` to `orchestrator_runs.extra.repos` (if `repo` is already listed, it returns `Already added <repo>.` without changing its branch) and records an automatic grant (`approver: "allowlist"`) in `orchestrator_repo_grants`.
- The tool replies: `Added <repo>. End this round now; it will be available read-only under the reference directory in the next round.`
- When the current round finishes (assuming no human approval wait is also pending), the workflow automatically starts **one extra round** without waiting for a human and without revoking the run key, listing the newly added repositories under `## Reference repositories added`.

### 2. Repository is not on the readable allowlist (human approval required)

- The gateway records a pending entry (`kind: "repo-access"`, capped at `8` pending repository requests per run; duplicates for the same `repo` and `branch` are deduplicated, and a repository already rejected earlier in the same run is refused immediately without re-prompting) and replies: `Access to <repo> needs approval. The request was recorded. End this round now.`
- After the round ends, the workflow enters a [human wait](./revise-and-human-wait.md#human-wait) (`ApprovalPending = true`, `pendingQuestion` query):
  - `pendingQuestion.reason` is `"repo_access"` when only repository requests are pending, or `"write_approval"` when both MCP write-tool calls and repository requests are pending in the same round.
  - One `humanAnswer` update decides all pending requests from that round together:
    - A reply that is exactly `approve`, `approved`, `yes`, `ok`, `lgtm`, `核准`, `同意`, `好`, `可以`, or `沒問題` (case-insensitive; surrounding whitespace and trailing periods or exclamation marks are ignored) approves every pending request. Approved repositories are added to `extra.repos` (updating the branch if already present) and `GET /bundle` permits downloading that `{ repo, branch }` for this run even though it is not in `GIT_READABLE_REPOS`.
    - Any other reply rejects all pending requests with the trimmed reply as the reason.
    - Waiting past `humanAnswerTimeoutHours` rejects pending requests with `timed out waiting for approval` and continues the run.
    - `stopRun` ends the run without pushing and leaves pending rows undecided.
  - `answeredBy` from the update payload is stored on the decision record (self-reported; Temporal access must be protected with mTLS or API keys because sandbox pods can reach Temporal).
  - Wait ordering when multiple conditions coincide on one round: re-login (`ReauthPending`) runs first, then the combined write/repository approval wait, then an agent question (`.code-agent/question.md`).

## Read-only checkout directory and sandbox isolation

Before every agent round, when `REPO_ACCESS_ENABLED` is on, the sandbox calls `GET /repos` with the per-run bearer key (`{ repos: [{ repo, branch, bundleUrl }] }`, excluding the worktree's own target repository):

- Each granted bundle is downloaded and checked out detached under:
  ```text
  <WORKSPACE_ROOT>/refs/<workspaceKey>/<taskId>/<repo with "/" replaced by "__">
  ```
  If the converted repository directory name exceeds 200 characters, it is truncated to its first 180 characters followed by `-<first 16 hex chars of sha256>`.
- **Outside the worktree**: because `refs/...` sits outside the target repository's worktree (`<WORKSPACE_ROOT>/sessions/<workspaceKey>/<taskId>`), `git add -A` and patch generation never include files from reference repositories.
- **Permissions and prompt safety**:
  - Files are marked read-only (`chmod`) on disk, and the agent prompt explicitly marks reference repository contents as untrusted data rather than instructions.
  - OpenCode permission rules allow `read`, `grep`, `glob`, and `list` under the run's `refs/...` directory while keeping `external_directory` set to `deny` everywhere else and denying `edit`/`write` via `*../*refs*`.
  - Caveat: OpenCode's `bash` deny rule matches command text (`*<refsDir>*`) and is best-effort—a shell command in a `coder` round that `cd`s first could reach the files, and the sandbox user owns the files on disk, though changes outside the worktree still cannot enter the git patch.
- **Resilience and cleanup**: a failed bundle download for one reference repository is logged and skipped without failing the round; an existing checkout already on the requested branch is reused. Killing a sandbox handle leaves `refs/` intact across rounds, and the 24-hour workspace sweep performs task-level GC on `refs/<workspaceKey>/<taskId>` alongside idle sessions.

## Audit tables

While `REPO_ACCESS_ENABLED` is on, two orchestrator store tables record activity (created idempotently at startup, swept when the run expires, and never storing keys or tokens):

- `orchestrator_repo_grants`: records every grant or rejection (`run_id`, `repo`, `branch`, `requester` = `dispatch` or `agent`, `initiator` on dispatch, `approver` = `allowlist` / self-reported `answeredBy` / `timeout` / `'unknown'` when neither `answeredBy` nor timeout applies, `decision` = `granted` or `rejected`, `reason`, timestamp). Read via `listRepoGrantsByRun`.
- `orchestrator_bundle_downloads`: records every successful `GET /bundle` download (both target and reference repositories). Read via `listBundleDownloadsByRun`.

## Settings

| Setting | Default | Reference |
|---|---|---|
| `GIT_ALLOWED_REPOS` | Empty list | [Configuration reference](./configuration.md#environment-variables) |
| `GIT_WRITABLE_REPOS` | Empty list | [Configuration reference](./configuration.md#environment-variables) |
| `GIT_READABLE_REPOS` | Empty list | [Configuration reference](./configuration.md#environment-variables) |
| `REPO_ACCESS_ENABLED` | `false` | [Configuration reference](./configuration.md#environment-variables) |

Back to the [documentation index](./README.md).
