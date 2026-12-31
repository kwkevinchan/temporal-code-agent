# Workspaces and Snapshots

Workspaces are first-class orchestrator resources (`ws-<32 hex>`) that let multi-step runs and follow-up chains share files, git changes, and an OpenCode session without pinning execution permanently to a single pod.

## Lifecycle

- **Scratch workspaces**: A run may start with `workspace: { scratch: true }` and no `repo`/`baseBranch`. The sandbox provisions an empty directory under `sessions/<workspaceKey>/<taskId>`. Later steps can clone a repository into the workspace while preserving the same OpenCode session.
- **Create / Resume**:
  - Starting without a `workspaceId` creates a new workspace and returns its opaque id (`ws-<32 hex>`).
  - Resuming with an existing `workspaceId` verifies ownership (`owner` from verified caller identity), checks that the repository is still on the readable list of the orchestrator (not the permission of the user), claims an exclusive lease, and restores the latest committed snapshot before running.
- **Owner isolation**: Any lookup or mutation whose caller does not match the workspace's `owner` returns `workspace_not_found`, avoiding workspace id probing across users.
- **Leases and parent delegation**:
  - Leases live in the orchestrator store (`orchestrator_workspaces` in Postgres). During long-running sandbox activities (`prepare`, `exec`, `verify`, `snapshot`), the sandbox renews the lease directly over HTTP (`POST /workspaces/:id/heartbeat` every `WORKSPACE_LEASE_HEARTBEAT_MS`, default 30 s; lease TTL `WORKSPACE_LEASE_TTL_MS`, default 2 min) without adding Temporal workflow history events. These renewals never shorten the lease, because its owner may have set a longer TTL.
  - During human, re-authentication, and write-approval waits, the workflow switches the lease to a bounded 25-minute wait TTL (capped at the remaining wait window, never shorter than `WORKSPACE_LEASE_TTL_MS`) and renews it on a coarse 10-minute interval (~144 ticks per 24 h wait, shared with user-ticket refresh when active). Keeping the renewal interval strictly under half the wait TTL lets a wait survive a single transient renewal failure without dropping the lease. If the workflow is force-terminated (`temporal workflow terminate`) or hits a hard run timeout without running cleanup, the lease automatically expires within 25 minutes so subsequent runs and `destroy` are unblocked (operators may also pass `force: true` to `destroyWorkspace`). Whenever execution resumes after a wait (including answered waits and `write_approval` / `repo_access` / `reauth` timeout-continue paths), the workflow immediately restores the normal short `WORKSPACE_LEASE_TTL_MS`.
  - Only one chain may hold an active lease at a time; a concurrent claimant receives `workspace_busy`.
  - When a parent workflow delegates a step to a child `codeAgentWorkflow`, the parent must pass `workspace.workspaceId`, `workspace.leaseId`, and `workspace.existingHandle` (including `id`, `path`, `sha`, and `sandboxQueue`). The child validates the parent's lease and its recorded `worktreePath` / `sandboxQueue` binding via `verifyWorkspaceLease` instead of calling `claimWorkspaceLease`, so it never collides with `workspace_busy` or creates a disconnected worktree, and leaves final snapshotting and lease release to the parent. The child can only lengthen the lease. The parent sets the longer TTL while the child runs and restores the normal TTL when the step ends.
- **Chain-end snapshots**:
  - Snapshots are captured whenever a chain ends (on success, failure, cancellation, stop, or timeout — including exits while waiting for human input, re-authentication, or write approval), never mid-chain. When exiting from a wait where the run key was already revoked, the workflow issues a short-lived zero-token run key solely to authenticate snapshot upload and revokes it immediately afterward.
  - Format: gzipped JSON envelope (`application/gzip`) stored in the orchestrator patch/blob store (`orchestrator_patches` in Postgres), governed by `WORKSPACE_SNAPSHOT_MAX_BYTES` (defaults to `MAX_PATCH_BYTES` / 20 MiB when unset, and overrides `MAX_PATCH_BYTES` independently even when configured larger).
  - Contents:
    - Git workspaces: `baseCommit` + binary `git diff` (staged, unstaged, and untracked files; excludes `.gitignore` entries and `.code-agent/question.md` / `.code-agent/memory.md`).
    - After a push (`codeAgentWorkflow`, or an `agent` step with `publishPr: true`), a worktree whose diff is exactly the pushed patch keeps neither the diff nor `baseCommit`: only the OpenCode session remains, and the next run starts from the branch as it is then. Changes that were made after the push, including files that `verifyCommands` created, keep the whole diff. A push of a child workflow in a shared workspace is not tracked.
    - Scratch workspaces: relative file entries and modes (excludes `.git`, `node_modules`, `.gitignore` patterns, sidecars, and symlinks).
    - OpenCode session: `opencode export <sessionId>` JSON.
  - If snapshot capture or upload fails (including `snapshot_too_large`), the previous committed snapshot is preserved untouched and the lease is still released.
- **Cross-pod restoration**:
  - Git snapshots check out their recorded `baseCommit` (fetching it or including it in private-repo bundles when the base branch has moved forward; the proxy only serves `?baseCommit=<sha>` values recorded server-side for that run by `sourceFor`) before applying the diff with `git apply --binary`, regardless of the new pod's worktree path. If `baseCommit` is no longer reachable, restore fails explicitly with `workspace_base_commit_missing`. At push time, `applyPatch` falls back to `git apply --3way --index` so non-conflicting upstream commits on the base branch merge cleanly.
  - OpenCode sessions are restored via `opencode import` and resumed explicitly with `opencode run -s <sessionId>` (never `--continue`, which matches by working directory).
- **Lost in-progress worktrees**:
  - If an in-progress worktree disappears on the sandbox pod (for example, routing to a pod that does not have it), sandbox activities fail immediately with non-retryable `workspace_lost`. The workflow fails without auto-retrying, reports which step lost the worktree, and leaves the previous chain-end snapshot intact.
- **TTL and tombstones**:
  - Idle expiry: `WORKSPACE_IDLE_TTL_DAYS` (default `7` days since last activity).
  - Admin hard maximum lifetime: `WORKSPACE_MAX_LIFETIME_DAYS` (default `30` days from creation, regardless of heartbeats).
  - Expired or explicitly destroyed workspaces transition to tombstones (`expired` or `destroyed`) for `WORKSPACE_TOMBSTONE_DAYS` (default `30` days) while freeing their snapshot blobs, so owners receive explicit `workspace_expired` / `workspace_destroyed` errors before final purge.

## Error Codes

| Code | Meaning |
|---|---|
| `workspace_not_found` | Workspace does not exist, was purged past tombstone retention, or belongs to a different owner. |
| `workspace_busy` | Another execution currently holds a live lease on this workspace. |
| `workspace_expired` | Workspace exceeded its idle TTL or admin hard lifetime (tombstone present). |
| `workspace_destroyed` | Workspace was explicitly destroyed (tombstone present). |
| `workspace_lease_lost` | Provided `leaseId` does not match the active lease, has already expired, or does not match the lease's bound `worktreePath` / `sandboxQueue`. |
| `workspace_lost` | In-progress worktree disappeared on the sandbox pod; chain fails without auto-retry and keeps the previous snapshot. |
| `workspace_base_commit_missing` | Snapshot's recorded `baseCommit` could not be found in the repository mirror or bundle during restore. |
| `snapshot_too_large` | Gzipped snapshot exceeded `WORKSPACE_SNAPSHOT_MAX_BYTES`; previous snapshot is preserved. |
| `workspace_repo_denied` | The repository of the workspace is no longer on the readable list of the orchestrator (`GIT_READABLE_REPOS`, `GIT_WRITABLE_REPOS`, `GIT_ALLOWED_REPOS`). The list is global: the permission of the user is not checked. |
| `workspace_source_mismatch` | A claim names another `repo` or `baseBranch` than the workspace has. A reused workspace holds the history of one of each. |

## Task-Level Sandbox Garbage Collection

`collectGarbage` inspects each individual task directory (`sessions/<workspaceKey>/<taskId>`) by its own mtime rather than the parent `<workspaceKey>` directory mtime. Under a frequently used `workspaceKey`, expired tasks (default 24 hours idle), their `<taskId>.source.json` files, and matching or orphaned `refs/<workspaceKey>/<taskId>` directories are reclaimed without disturbing active tasks.

## STS Soft Guard (Not Hard Isolation)

The StatefulSet sandbox provider (`@temporal-code-agent/sandbox-sts`) enables a soft guard inside OpenCode for `coder` runs:

- `external_directory` stays `deny` (except read-only `refsDir/**` when reference repositories are granted).
- `bash` defaults to `deny` (`*`) with a narrow allowlist of standard development and inspection commands (extendable via `SANDBOX_BASH_EXTRA_ALLOW`) followed by explicit deny patterns blocking obvious parent traversal (`*../*`), shared PVC browsing (`*/workspace/*`), system paths, network clients (`curl`, `wget`, `ssh`, `scp`, `nc`), and environment dumps (`env`, `printenv`).
- An OpenCode plugin (`assets/opencode-git-guard.mjs`) answers `git commit`, `git push`, `git remote`, `gh`, `glab`, `curl`, and reading `GITHUB_TOKEN` or `GITLAB_TOKEN` before the permission rules do. The model reads that the sandbox has no Git credentials and whether the orchestrator opens the pull or merge request.

**Important security boundary**: This STS soft guard is **accident prevention only, not security isolation**. All runs scheduled onto a StatefulSet pod execute under the same container UID and share the same `/workspace` PVC; any process running in the pod can technically read other worktrees on the shared PVC. Hard per-user isolation requires a dedicated per-user sandbox provider (such as an `agent-sandbox` provider with one isolated sandbox per user).

## Project configuration of OpenCode

OpenCode does not take its configuration from the repository in the work directory:

- Every `opencode` process has `OPENCODE_DISABLE_PROJECT_CONFIG=1`. This also keeps the `AGENTS.md` or `CLAUDE.md` of the repository out of the prompt.
- During a `researcher` run, `.opencode/`, `opencode.json`, and `opencode.jsonc` at the root of the work directory are moved aside and put back afterwards, so the agent cannot read them either.
- A `coder` run keeps these files in place, because it may have to change them. It runs code of the repository anyway.

OpenCode tool permissions are not a security boundary. See the soft guard above and [Configuration reference](./configuration.md#custom-role-prompts).

## Settings

| Setting | Default | Reference |
|---|---|---|
| `WORKSPACE_IDLE_TTL_DAYS` | `7` | [Configuration reference](./configuration.md#environment-variables) |
| `WORKSPACE_MAX_LIFETIME_DAYS` | `30` | [Configuration reference](./configuration.md#environment-variables) |
| `WORKSPACE_TOMBSTONE_DAYS` | `30` | [Configuration reference](./configuration.md#environment-variables) |
| `WORKSPACE_LEASE_TTL_MS` | `120000` | [Configuration reference](./configuration.md#environment-variables) |
| `WORKSPACE_LEASE_HEARTBEAT_MS` | `30000` | [Configuration reference](./configuration.md#environment-variables) |
| `WORKSPACE_SNAPSHOT_MAX_BYTES` | Value of `MAX_PATCH_BYTES` (`20971520`) | [Configuration reference](./configuration.md#environment-variables) |
| `MAX_PATCH_BYTES` | `20971520` | [Configuration reference](./configuration.md#environment-variables) |
| `SANDBOX_BASH_EXTRA_ALLOW` | Unset | [Configuration reference](./configuration.md#environment-variables) |

Back to the [documentation index](./README.md).
