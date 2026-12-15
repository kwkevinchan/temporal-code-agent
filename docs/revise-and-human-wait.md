# Workflow input and human wait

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

A large `spec` (review comments, CI logs) is truncated to `MAX_SPEC_CHARS` in `readInput`. The GitHub Actions and GitLab CI examples truncate that text again before `temporal workflow start`, because the original workflow input stays in history. See [`examples/github-action/`](../examples/github-action/README.md) and [`.gitlab/code-agent/`](../.gitlab/code-agent/README.md). When continuing an existing pull request, set `baseBranch` to that pull request's base and `targetBranch` to its `code-agent/*` head.

### Human wait (coder)

A coder run waits in Temporal instead of ending when:

1. verify attempts are exhausted and still failing
2. the revision cap is reached (no sandbox yet; after an answer the run creates one)
3. the agent wrote `.code-agent/question.md` (coder only; the file is read from the
   worktree, excluded from the patch, then deleted)

While waiting:

- Query `pendingQuestion` returns `{ reason, question, lastVerify?, branchUrl?, changeUrl? }`
  (`reason` is `verify_failed`, `revision_limit`, `agent_question`, `write_approval`, or `repo_access`) or is empty when not waiting.
  `write_approval` lists MCP write calls that are waiting for a person, and also lists repository requests when both are pending. `repo_access` is only repository requests. See [Write tools](./mcp-gateway.md#untrusted-results-and-write-tools) and [Read-only repository access](./repository-access.md).
- Signal `humanAnswer` `{ answer, answeredBy? }` appends a `## Human answer` section to the spec
  and continues in the same worktree. That answer text is not stored outside workflow history.
  For `write_approval` and `repo_access`, the same signal approves or rejects every pending request from that wait (see [Write tools](./mcp-gateway.md#untrusted-results-and-write-tools)) and the next round is headed `## Write approval` and, when repositories were included, `## Repository access`.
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
