# Revise Mode and Human Wait

This guide covers `codeAgentWorkflow` inputs, revise mode on existing `code-agent/*` pull or merge requests, trigger integrations (GitHub Actions, GitLab CI, and Backstage), and human wait states (`pendingQuestion`, `humanAnswer`, and `stopRun`).

## Workflow input

`codeAgentWorkflow` accepts a single input object:

| Field | Required | Default / constraint | Description |
|---|---|---|---|
| `role` | Yes | `"researcher"` or `"coder"` | `researcher` runs read-only Q&A without modifying files or pushing; `coder` edits files, runs verification, and pushes a `code-agent/*` branch. |
| `workspaceKey` | No | `^[a-z0-9][a-z0-9-]{0,62}$` (1–63 chars: lowercase letters, digits, and `-`, starting with a letter or digit) | Routing and locking key; runs sharing a `workspaceKey` map to the same sandbox shard via rendezvous hashing and serialize worktree access. A given value with uppercase letters or underscores (such as `PR-42` or `pr_42`) fails input validation. When omitted, the workflow derives it from the workflow ID. |
| `repo` | Yes (optional when `workspace.scratch: true`) | `owner/name` or `group/.../name` (segments match `[A-Za-z0-9_.-]+`, not `.` or `..`) | Target repository; must be readable (`researcher`) or writable (`coder`) on the orchestrator. GitHub and SSH hosts stay limited to 2 segments (`owner/name`), while GitLab supports multi-level nested subgroups (`group/subgroup/project`). |
| `baseBranch` | Yes (optional when `workspace.scratch: true`) | Valid git branch name | Branch to branch from (new PR/MR) or the PR/MR's target branch (revise mode). Cannot start with `code-agent/` when `targetBranch` is set. |
| `spec` | Yes | Truncated to `MAX_SPEC_CHARS` (`32000`) | Task instructions, question, or review/CI feedback for the agent. |
| `delegation` | No | `{ requestedBy?, approvedBy?, grant?, ticket? }` | Optional delegation envelope carrying caller identity, HMAC grant, and encrypted JWE user ticket. |
| `workspace` | No | `{ workspaceId?, leaseId?, scratch?, sessionId?, existingHandle? }` | Optional first-class workspace options. When `workspace.scratch: true`, `repo` and `baseBranch` are optional. See [Workspaces](./workspaces.md). |
| `verifyCommands` | No | `.code-agent.json` `verify`, or `package.json` auto-detection | Explicit shell commands run after each `coder` edit round. |
| `verifyCwd` | No | `.code-agent.json` `cwd`, or worktree root | Repository-relative working directory for verification commands. |
| `maxVerifyAttempts` | No | `3` (integer `1..10`) | Maximum `coder` edit-and-verify rounds per cycle before waiting for a human. |
| `targetBranch` | No | Existing `code-agent/*` branch (`coder` only) | Enables revise mode: checks out and fast-forward pushes this branch instead of opening a new PR/MR. |
| `maxRevisions` | No | `3` (integer `1..10`) | Maximum `code-agent` commits on `targetBranch` ahead of `baseBranch` before waiting for a human. |
| `approvers` | No | `1..20` `group:<name>` or `user:<name>` refs | Copied into the `ApprovalGroups` search attribute while the run waits for a human. |
| `humanAnswerTimeoutHours` | No | `12` (`> 0` and `< 24`) | Hours to wait for a human signal before timing out (must stay shorter than the 24-hour workspace garbage collection sweep). |
| `prTitle` | No | Written by the coder, else the first line of `spec` | Title of the commit and of the pull or merge request. See [Pull request title and description](./connect-a-git-host.md#pull-request-title-and-description). |
| `prTemplate` | No | Template of the repository or the operator | Description template, at most 16000 characters. |
| `prTemplatePath` | No | — | Description template file, relative to the root of the repository. `prTemplate` wins over it. |

## Revise mode

Use revise mode when a `coder` run has already opened a `code-agent/*` branch and pull or merge request, and you want the agent to address code review comments or a failed CI pipeline on that same branch rather than opening a second PR/MR.

### Branch fields and push behavior

- Set `baseBranch` to the pull or merge request's **base/target branch** (for example `main`). `readInput` rejects a `code-agent/*` value in `baseBranch` when `targetBranch` is set so the revision counter cannot be bypassed.
- Set `targetBranch` to the pull or merge request's **`code-agent/*` head/source branch** (matching `^code-agent/[A-Za-z0-9._/-]+$`, without `..`). `targetBranch` is rejected for `researcher` runs.
- Reuse a consistent `workspaceKey` across revisions of the same change (for example `pr-42` or `mr-17`).
- During workspace preparation, the sandbox checks out `targetBranch` instead of `baseBranch` (from the orchestrator's `/bundle` endpoint when `sourceFor` returns a `bundleUrl`, or directly from `https://github.com/<owner>/<name>.git` when no bundle URL is used).
- When verification passes, `pushAndOpenPR` commits with the `code-agent` identity (`code-agent <code-agent@users.noreply.github.com>`), performs a **fast-forward push** to `targetBranch`, and looks up the existing open PR/MR (`findChange`) instead of creating a new one. If another push moved `targetBranch` while the run was executing, the non-fast-forward push fails cleanly without force-pushing.

### Revision cap (`maxRevisions`)

Before issuing a run key or allocating a sandbox, the workflow calls `countAgentRevisions` to count commits on `targetBranch` not reachable from `baseBranch` whose committer email is `code-agent@users.noreply.github.com`. Repository-memory commits (`chore: repository memory`) are excluded from this count.

When `revisionCount >= maxRevisions` (default `3`, max `10`):

1. The run does **not** start the sandbox or discard the request. Instead, it enters a [human wait](#human-wait) with `reason: "revision_limit"` (`ApprovalPending = true`).
2. If a human sends `humanAnswer`, the reply is appended to `spec`, the workflow allocates a sandbox, and the coder runs a new revision cycle on `targetBranch`.
3. If `stopRun` arrives or `humanAnswerTimeoutHours` elapses, the run finishes without pushing.

### Spec truncation (`MAX_SPEC_CHARS`)

`MAX_SPEC_CHARS` is a compile-time constant (`32000` Unicode code points in `packages/core/src/domain/shared/constants.ts`), not an environment variable.

- Inside the workflow, `readInput` truncates `spec` to `32000` characters with `truncateHeadTail` (preserving both the beginning and the end of the text with an omitted-count marker in the middle). Later additions appended during the workflow—such as `## Human answer`, write-approval outcomes, or re-login notices—are also truncated back to `MAX_SPEC_CHARS`.
- **Why trigger scripts truncate a second time before `temporal workflow start`**: Temporal records the raw workflow start payload in the workflow execution history *before* workflow code runs `readInput`. Review threads and failed CI logs can easily reach megabytes; truncating `spec` to `32000` characters inside the CI/trigger script before calling `temporal workflow start` keeps the initial `WorkflowExecutionStarted` history event small.

### Triggering revise runs

#### GitHub Actions

See [`examples/github-action/README.md`](../examples/github-action/README.md) for setup details:

- **Initial dispatch**: [`code-agent-dispatch.yml`](../examples/github-action/code-agent-dispatch.yml) starts a `coder` run when an issue receives the `code-agent` label.
- **Pull request revision**: copy [`code-agent-revise.yml`](../examples/github-action/code-agent-revise.yml) and [`revise-payload.mjs`](../examples/github-action/revise-payload.mjs) to `.github/workflows/` on the default branch. The job runs only for same-repository (non-fork) pull requests whose head branch starts with `code-agent/` and whose base branch does not, on three events:
  1. `pull_request_review` submitted with `changes_requested` by `OWNER`, `MEMBER`, or `COLLABORATOR`.
  2. `workflow_run` completing with `failure` for one of the watched CI workflows.
  3. `pull_request` labeled `code-agent-fix` by an actor with `admin`, `maintain`, `write`, or `triage` repository permission (combines trusted review comments and the latest failed CI run logs).
- `revise-payload.mjs` truncates `spec` to `32000` characters, sets `workspaceKey` to `pr-<number>`, `baseBranch` to the PR base, `targetBranch` to the PR head, optional `approvers` from `CODE_AGENT_APPROVERS`, and starts workflow ID `pr-<number>-revise-<github_run_id>`.

#### GitLab CI

See [`.gitlab/code-agent/README.md`](../.gitlab/code-agent/README.md), [`.gitlab-ci.yml`](../.gitlab/code-agent/.gitlab-ci.yml), and [`revise.mjs`](../.gitlab/code-agent/revise.mjs):

- Include `.gitlab/code-agent/.gitlab-ci.yml` in the root `.gitlab-ci.yml`. Because `.gitlab/**` is in the built-in blocked paths, agent patches cannot modify this pipeline or script.
- When a merge request pipeline (`merge_request_event`) runs on a `code-agent/*` source branch carrying the `code-agent-fix` label, `revise.mjs` fetches unresolved MR discussions and up to five failed job logs from the latest failed MR pipeline, truncates `spec` to `32000` characters, and starts workflow ID `mr-<iid>-revise-<pipeline_id>` with `workspaceKey: "mr-<iid>"`, `baseBranch` set to the MR target branch, and `targetBranch` set to the MR source branch.
- Provide `CODE_AGENT_GITLAB_TOKEN` (`read_api` project access token) and `TEMPORAL_ADDRESS` as **unprotected** masked CI/CD variables (merge request pipelines on `code-agent/*` run on unprotected branches), while keeping deployment secrets **Protected**.
- When the head commit author is `code-agent <code-agent@users.noreply.github.com>`, the job exits early so the agent's own push does not trigger another revise loop while the label remains attached. Core, sandbox, and `.gitlab/code-agent/revise.mjs` all support multi-level GitLab subgroups (`group/subgroup/.../project`).

#### Backstage entity and AI Chat skill

See [`examples/backstage/entities.yaml`](../examples/backstage/entities.yaml) and [`examples/backstage/skills/code-agent/SKILL.md`](../examples/backstage/skills/code-agent/SKILL.md):

- `examples/backstage/entities.yaml` registers both `temporalworkflow:default/delegation` (`workflowType: delegationWorkflow`) and `temporalworkflow:default/code-agent` (`workflowType: codeAgentWorkflow`, `taskQueue: code-agent`) in the Backstage Catalog, together with their contracts and update forms (`humanAnswer`, `stopRun`, `reauth`) so Backstage can validate plans and inspect or signal runs.
- AI Chat starts both new and revise runs through **delegation** (`delegationWorkflow`), not direct `temporal:start-workflow`. List `temporalworkflow:default/code-agent` under `aiChat.delegation.workflows` and load `examples/backstage/skills/code-agent/SKILL.md`: the chat model agrees on the repository, `baseBranch` (and `targetBranch` on `code-agent/*` when revising an existing PR/MR, plus optional `maxRevisions` and `approvers`), and `spec` with the user, calls `propose_delegation` with `includeConversation: true`, and acts on the tool result — asking the user to review the confirmation card only on `awaiting_confirm`, directing them to the on-screen authorize button on `auto_approved`, asking for missing fields and retrying once on `information_missing`, or reporting directly that no plan was created and why (without claiming a confirmation card exists, retrying at most once) on failure.
- Direct dispatch through `temporal:start-workflow` is not used by AI Chat; for non-AI-Chat Backstage callers it works only when `grant.allowUnverifiedRuns` is `true` and carries no user identity.

## Human wait

Instead of failing or exiting immediately, a run pauses in Temporal and waits for a human decision in five situations:

| `pendingQuestion.reason` | Roles | When it enters the wait | Effect of `humanAnswer` | Effect of timeout |
|---|---|---|---|---|
| `verify_failed` | `coder` | All `maxVerifyAttempts` rounds produced changes whose verification commands still fail. | Appends `## Human answer` to `spec` and runs another `maxVerifyAttempts` cycle in the same worktree. | Ends the run without pushing. |
| `revision_limit` | `coder` | `targetBranch` already has `>= maxRevisions` `code-agent` commits ahead of `baseBranch` (checked before sandbox creation). | Appends `## Human answer` to `spec`, creates the sandbox, and starts the revision cycle. | Ends the run without pushing. |
| `agent_question` | `coder` | The agent wrote `.code-agent/question.md` because it needed a human decision (capped to `4000` chars, excluded from the patch, then deleted). | Appends `## Human answer` to `spec` and continues in the same worktree. | Ends the run without pushing. |
| `write_approval` | `researcher`, `coder` | The round recorded pending per-call MCP write tool requests (or both MCP write calls and repository access requests). See [Write tools](./mcp-gateway.md#untrusted-results-and-write-tools). | A reply that is exactly an approval word approves all pending items; any other reply rejects all with that reason, then runs the next round. | Marks pending items rejected (`timed out waiting for approval`) and continues the run. |
| `repo_access` | `researcher`, `coder` | The round recorded only pending `request_repo_access` requests for repositories outside the readable allowlist. See [Read-only repository access](./repository-access.md). | Same approval-word rule as `write_approval`; approved repositories are checked out read-only for the next round. | Marks pending requests rejected (`timed out waiting for approval`) and continues the run. |

### Query and updates

- **Query `pendingQuestion`**: returns `{ reason, question, lastVerify?, branchUrl?, changeUrl? }` while the run is waiting, or `undefined` when not waiting. When `targetBranch` is set, the orchestrator populates `branchUrl` and `changeUrl` (when an open PR/MR exists) so reviewers can open the branch or PR/MR directly from the prompt.
- **Update `humanAnswer` (`{ answer, answeredBy? }`)**:
  - `answer` is required and must contain at least one non-whitespace character; if `answeredBy` is supplied, it must also contain at least one non-whitespace character (`answeredBy` is trimmed and self-reported). If either `answer` or `answeredBy` is empty or whitespace-only, the Temporal Update validator rejects it before entering workflow history and the run stays in the wait. Updates arriving when the workflow is not waiting, or duplicate updates after the first valid answer, are also rejected by the validator.
  - For `verify_failed`, `revision_limit`, and `agent_question`, the reply is formatted as `## Human answer` (or `## Human answer (<answeredBy>)`) and appended to `spec` in workflow history only—question answer text is never written to the orchestrator database.
  - For `write_approval` and `repo_access`, one reply decides every pending item captured for that wait. A reply that is exactly `approve`, `approved`, `yes`, `ok`, `lgtm`, `核准`, `同意`, `好`, `可以`, or `沒問題` (case-insensitive; surrounding whitespace and trailing periods or exclamation marks are ignored) approves all pending items; anything else, including an approval word with more text such as `yes, go ahead`, rejects all of them using the trimmed reply as the rejection reason. The next round's prompt receives `## Write approval` and/or `## Repository access`.
- **Update `stopRun` (`{ reason?, stoppedBy? }`)**:
  - Ends the run without pushing. Both `reason` and `stoppedBy` are optional (an empty `{}` or omitted payload is accepted), but if either `reason` or `stoppedBy` is present and is empty or whitespace-only, the Temporal Update validator rejects it before entering workflow history.
  - If a valid `stopRun` arrives during a wait, the wait exits immediately. For `write_approval` and `repo_access`, `stopRun` ends the run without marking pending requests approved or rejected.
  - If a valid `stopRun` arrives while an agent round is actively running, the current round finishes first and the workflow exits without pushing.

### Search attributes

On entering any of the five human-wait states, the workflow upserts:

- `ApprovalPending` (`Bool`): `true` while waiting, `false` upon leaving (answer, stop, or timeout).
- `ApprovalGroups` (`KeywordList`): set to `input.approvers` when `approvers` was supplied on the workflow input, and cleared to `[]` upon leaving.

Upserting an unregistered search attribute causes Temporal to fail the workflow task and retry indefinitely. Register `ApprovalPending` (`Bool`) and `ApprovalGroups` (`KeywordList`) on the Temporal namespace before running workflows, or set `UPSERT_SEARCH_ATTRIBUTES=false` (Helm: `upsertSearchAttributes: false`) to disable all search attribute upserts (this switch also covers `ReauthPending`).

### Run key, sandbox, and user ticket lifecycle while waiting

- **Run key revocation and budget**: before entering a wait, the orchestrator revokes the active per-run proxy key so no token can call `/v1` or `/mcp` while paused. When the wait is answered, a fresh run key is issued whose `maxTokens` is the remaining token budget (`orchestrator_runs` accumulates `used_tokens` across key reissues).
- **Sandbox retention**: the sandbox handle and worktree stay allocated during the wait (except `revision_limit`, which waits before creating a sandbox). Only the workflow's final cleanup block revokes the key and kills the sandbox handle. If the sandbox pod or shard disappears during the wait, resuming fails with a non-retryable `SandboxLostDuringWait` `ApplicationFailure`.
- **User ticket refresh, workspace leases, and wait ordering**: when a run carries an encrypted user ticket ([Token exchange](./token-exchange.md)), the wait loop wakes every `TOKEN_EXCHANGE_REFRESH_INTERVAL` (default 10 minutes) to refresh the token so an idle SSO session does not expire. Active workspace leases switch to a bounded 25-minute wait lease TTL and renew at an interval of up to 10 minutes (taking the shorter interval when combined with ticket refresh). If multiple wait conditions occur at the end of the same round, re-login (`ReauthPending`) runs first, followed by `write_approval` / `repo_access`, followed by `agent_question` (a renewed sign-in executes `maybeWriteApproval` before moving to the next round and skips any question from that round).

### Sending updates from Backstage

[`examples/backstage/entities.yaml`](../examples/backstage/entities.yaml) configures both manual signal forms and the Backstage Temporal plugin's Approval Drawer on the `TemporalWorkflow` entity:

1. **`spec.messages.updates`** declares JSON Schema forms for `humanAnswer` (required `answer` textarea, `userField: answeredBy` auto-filled by Backstage) and `stopRun` (optional `reason` with `pattern: '\S'`, `userField: stoppedBy`).
2. **`spec.approval`** wires the Approval Drawer:
   - `searchAttribute: ApprovalPending` and `summaryQuery: pendingQuestion` display the pending reason, question/approval details, verification output, and PR/branch links when `ApprovalPending` is `true`.
   - `approve` sends update `humanAnswer`. Note: when answering a `write_approval` or `repo_access` wait from this drawer, reply with only an approval word (such as `approve` or `yes`) to approve, or enter a non-approval reason (such as `no, use staging`) to reject the tool call while letting the run continue.
   - `reject` sends update `stopRun`, which terminates the entire run without pushing.
3. **Backstage `app-config.yaml`**:
   - Set `temporal.searchAttributes.approvers: ApprovalGroups` so the **Awaiting my approval** view filters runs by the `ApprovalGroups` search attribute.
   - Include `humanAnswer` and `stopRun` (plus `reauth` if [token exchange](./token-exchange.md) is enabled) in `temporal.control.allowedUpdates`.

## Settings

| Setting | Default | Reference |
|---|---|---|
| `UPSERT_SEARCH_ATTRIBUTES` | `true` | [Configuration reference](./configuration.md#environment-variables) |

Back to the [documentation index](./README.md).
