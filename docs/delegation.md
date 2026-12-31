# Delegation and Quota Workflows

The orchestrator runs two Temporal workflows alongside `codeAgentWorkflow`:

- **`delegationWorkflow`**: executes a multi-step delegation plan composed of sandbox agent steps (`kind: "agent"`) and child workflow invocations (`kind: "workflow"`), enforcing frozen budgets, timers, validated Updates, workspace handoff, encrypted offline-token exchange, and owner-verified result delivery.
- **`userQuotaWorkflow`**: enforces per-user concurrency limits (default `2` active chains per user, configurable via `DELEGATION_MAX_CONCURRENT_PER_USER` in range `1..20`) with strict FIFO queueing via Temporal `signalWithStart`, cancellation while queued, dead-waiter skipping, periodic active-slot liveness sweeps (`isWorkflowRunning`, every 5 minutes by default) to evict force-terminated or closed workflows, notifying queued `delegationWorkflow` runs via the internal `quotaSlotGranted` Signal, exiting automatically after 10 minutes idle, and calling `continueAsNew` after processing 500 events.

## Plan Execution and `invokeTarget`

Each step in a delegation plan is either:

1. **Agent step (`kind: "agent"`)**: runs in the chain's single shared workspace (`SandboxProvider.create` / `exec` / `verify`), carrying the same OpenCode `sessionId` across steps and capturing a chain-end snapshot on exit. The sandbox has no Git remote credentials, so the agent only edits and checks files.
   - With `publishPr: true`, the changes are committed and pushed by the orchestrator, and a pull or merge request is opened (`pushAndOpenPR`). It needs `role: "coder"`, `repo` and `baseBranch`; `prTitle` is optional. The links are in the `summary` and `output` (`changeUrl`, `branchUrl`, `compareUrl`, `artifacts`) of the step. A step without changes completes and opens nothing. See [Publishing steps](#publishing-steps).
   - All agent steps share one sandbox, so a confirmed plan is refused (`InvalidDelegationPlan`) when its agent steps name more than one `repo`, when an agent step without `repo` comes before the step with `publishPr: true`, when more than one step has `publishPr: true`, when agent steps with `repo` name different `baseBranch` values, or when the first of them has no `baseBranch`. `addStep` refuses a step that would cause one of these conflicts.
2. **Child workflow step (`kind: "workflow"`)**: invoked strictly through `invokeTarget(target, input)`. The current implementation executes a Temporal child workflow in the same namespace with child workflow ID `<delegationWorkflowId>/step-<1-based-index>-<stepId>` and `WAIT_CANCELLATION_COMPLETED`, validating inputs and outputs at runtime against the target entity's versioned JSON Schema contract (`contracts/delegation.contract.json`, `contracts/code-agent.contract.json`). Moving to Temporal Nexus later only requires replacing `invokeTarget`.

When a child workflow step sets `target.passWorkspaceLease: true`, `delegationWorkflow` passes the chain's `workspaceId`, `leaseId`, `existingHandle`, and `sessionId` into the child input so the child validates the parent's lease via `verifyWorkspaceLease` instead of colliding on `workspace_busy`. The handle is the sandbox of the chain. When no agent step ran before the child, the orchestrator creates that sandbox first: with the repository when the child input has `repo` and `baseBranch` (checked out at `targetBranch` when the input sets one and `role` is not `researcher`), else empty. For child identity handoff, the orchestrator's `prepareChildDelegation` activity mints a fresh single-use child-bound internal grant and (when the parent run holds an encrypted ticket) re-encrypts a child-bound JWE ticket rather than replaying the parent's grant or ticket.

### Publishing steps

In a verified delegation, an agent step with `publishPr: true` runs as a `codeAgentWorkflow` child in the sandbox of the chain, under the lease of the chain. The plan and the public fields stay the same. The child ID is `<delegationWorkflowId>/step-<1-based-index>-<stepId>`, and it runs on the task queue of the delegation, so the worker there must register `codeAgentWorkflow`.

- **Checks**: a failed check starts another round, up to 3. Without `verifyCommands`, the child uses `.code-agent.json` or detects the commands, for example from the `package.json` of a Node.js repository. When the last round fails, the child asks a person.
- **Waits**: a question of the agent, a write call that needs approval, and a repository access request pause the child. Answer them with the `humanAnswer` Update of the child workflow. Without an answer in time, or after `stopRun`, the step fails.
- **Limits**: the step counts as a `workflow` step. It has 23 hours, its tokens and tool calls do not count toward the limits of the chain, and the token limit of `codeAgentWorkflow` applies.
- **Branch**: `code-agent/<workspaceKey>-<taskId>`, where `taskId` comes from the run of the child. The workflow link in the description is the child.
- **Differences to other agent steps**: the child cannot add steps with `delegation_add_step`, and it does not move to another sandbox when the sandbox of the chain is lost.

An unverified delegation (`ALLOW_UNVERIFIED_RUNS`) cannot hand its workspace to a child. There the delegation runs the step itself: one run of the agent and of `verifyCommands` (no check without them), no waits, and the branch `code-agent/<workspaceKey>-<stepId>-<short run id>`.

## Governance Rules and Timers

All limits and `denyEntities` are frozen into the plan at confirmation time and re-checked on dynamically added steps. The tool call, token and execution time limits cover `agent` steps only. A `workflow` step has the limits of its own workflow (for `codeAgentWorkflow`, see its token limits and `humanAnswerTimeoutHours`), so a delegation has no total token limit. An agent step that runs as a child (see [Publishing steps](#publishing-steps)) is a `workflow` step here. The default values below are also the **ceilings** that `normalizeDelegationLimits` enforces (clamps). An operator can change the four budgets (steps, tool calls, tokens, execution time), see [Budgets](#budgets). The ceilings for the approval wait and the consecutive failures are fixed:

| Rule | Default / Ceiling | Behavior |
|---|---|---|
| Circuit breaker | `3` consecutive failures | Resets on any step success; tripping halts the chain (`reason: "circuit_breaker"`) and exposes `circuitBreakerTrippedAt` via `delegationStatus`. |
| Step cap & DoD | `10` steps | Initial plan and `addStep` Updates cannot exceed `maxSteps`. Self-added steps require non-empty `dod` and `entityRef` and are re-checked against `limits.denyEntities`. |
| Tool call cap | `40` calls | Enforced in real time by the MCP gateway via the run's remaining `maxToolCalls` cap (counting upstream MCP `isError: true` responses) and counts agent steps only; reaching the cap stops the chain before the next step (`tool_call_budget_exceeded`). |
| Token budget | `500,000` tokens | Enforced per step via `issueRunKey` remaining cap and accumulated across agent steps (`token_budget_exceeded`). The chain stops before the next step. A chain whose last step completes is `completed`, also when that step went over the limit. `usedTokens` in the result also includes child workflows. Step outcomes, the status, and the result also carry `inputTokens`, `outputTokens`, `cachedInputTokens`, and `cacheWriteTokens` when the model server reports them. |
| Execution wall clock | `2` hours | Measures agent steps only; **pauses** during approval waits and quota queueing. Firing mid-step cancels the active step and exits with `execution_timeout`. |
| Workflow step time | `23` hours per step | Not configurable. When it ends, the child is cancelled and the chain exits with `execution_timeout`. The workspace lease and the run record are renewed while the child runs. A waiting child keeps its quota slot. |
| Approval wait timeout | `24` hours | Independent timer per approval wait. Expiring stops the entire chain (`approval_timeout`). Workspace leases renew on a coarse 10-minute interval with a 25-minute wait TTL while paused, and the run record expiry is extended so encrypted auth state outlives long queue + approval waits. |
| Plan TTL | `8` hours | Clamped to at most 8 hours from plan creation. Applies **while queued** in `userQuotaWorkflow`; expiring while queued cancels the quota request and exits with `plan_expired`. |
| Concurrency quota | `2` active / user (`1..20`) | Per-user `userQuotaWorkflow` (`quotaWorkflowIdFor(owner)` normalizes to `delegation-quota:<owner.trim().toLowerCase()>`) queues excess chains in strict FIFO order and notifies queued `delegationWorkflow` runs via the internal `quotaSlotGranted` Signal. Queued chains may be stopped/cancelled at any time; periodic liveness sweeps (default 5 min via `isWorkflowRunning`) evict force-terminated active workflows, the quota workflow exits after 10 min idle, and calls `continueAsNew` after 500 processed events. Proactive report chains set `quota.exempt: true` to bypass quota slots. |

A `workflow` step fails when its child returns the `reason` `human_answer_timeout`, `stopped` or `revision_limit`: the child ended normally, but did not do its work.

**Limitation**: the sandbox deletes a worktree that was idle for 24 hours. When more than 24 hours pass between two agent steps, the second one does not find the files of the first one.

Delegations that started before this version keep the old rules until they end: child workflows count toward the limits and share the 2 hours.

## Temporal Updates and Queries

`delegationWorkflow` uses validated Temporal Updates (not signals) for human and upstream interactions:

- **`approveStep`**: approves or rejects the currently pending step (`stepId` must match; duplicate decisions are rejected by the validator so an approved step executes at most once). For a `workflow` step, `waitingForApproval` also has `input` (secrets redacted), `inputHash`, and `selfAdded: true` when the step was added to the running delegation. For an `agent` step it has `repo`, `baseBranch`, `publishPr`, and `prTitle`, each only when the step sets it. Show them to the approver. Send `inputHash` with the decision; a value that does not match is rejected with `InputHashMismatch`. A decision without `inputHash` is still accepted.
- **`addStep`**: dynamically appends a step after validating `maxSteps`, non-empty `dod`, non-empty `entityRef`, uniqueness, and `limits.denyEntities`. Sandboxed agents running inside a delegation step can invoke `addStep` via either the built-in MCP tool `delegation_add_step` or `POST /delegation/steps` on the orchestrator proxy, authenticated with their live `runKey`; for `kind: "workflow"` steps, the orchestrator strictly resolves `target` from the confirmed plan for that `entityRef` by default (embedders may allow additional resolution only by explicitly injecting the optional `resolveTarget` resolver), rejecting invalid calls with `UnapprovedWorkflowTarget`, `NestedDelegationForbidden`, `TargetSpoofingForbidden`, `NotADelegationRun`, or `AddStepNotConfigured`. Workflow-level validation rules remain enforced by the Update validator. An added `kind: "workflow"` step, and an added agent step with `publishPr: true`, always waits for `approveStep`, because nobody saw it when the plan was confirmed.
- **`appendMessage`**: attaches a verbatim user message for subsequent agent steps without creating a separate sub-session.
- **`stopDelegation`**: cancels the active step scope (if any) and gracefully finalizes the chain (snapshot, result delivery, token revocation, quota release).
- **`delegationStatus`** (Query): returns live progress, `waitingForApproval`, `circuitBreakerTrippedAt`, `resultFinalized`, and `finalResult`.

## Offline Token Handling and Security

1. **Encrypted transit and storage**: The offline refresh token is sealed into a JWE compact ticket (`alg: "dir"`, `enc: "A256GCM"`, `TOKEN_EXCHANGE_KEY`) before entering `delegation.ticket`. Plaintext tokens never appear in workflow input, Temporal Event History, or sandbox activities.
2. **Fresh per-call exchange and rotation**: `acceptDelegationAuth` stores only the JWE ciphertext with `offlineDelegation: true` in `RunStore`. On every MCP tool call and result delivery, `TokenExchangeService` exchanges the stored offline token for a fresh access token (without cross-call caching), atomically saves any rotated refresh token back into the encrypted JWE, and performs second-stage exchange via Backstage `keycloak-bearer /refresh` when configured.
3. **Keycloak realm `Revoke Refresh Token` must stay OFF**: Parent and child workflows share the same offline refresh token. Keep **Revoke Refresh Token** disabled in Keycloak realm settings (see [Token exchange setup](./token-exchange.md#step-by-step-setup)); enabling it causes a child refresh to invalidate the parent's refresh token, breaking final result delivery and end-of-chain revocation.
4. **Active revocation**: On every chain exit (completion, failure, stop, cancellation, timeout, or expiry), `revokeDelegationAuth` performs a best-effort revocation of the latest rotated refresh token at the IdP, when the token is an offline token (JWT `typ: "Offline"`). A token with `typ: "Refresh"` is never revoked, because revoking an online token can sign the user out of the browser session of the same client. A token with no readable `typ` (an opaque token, or a JWT without `typ`) is revoked only when `TOKEN_EXCHANGE_REVOKE_OPAQUE=true` (Helm: `tokenExchange.revokeOpaque`, default `false`); set it for an IdP that issues opaque offline refresh tokens. Every skipped token is logged with a warning. Revocation uses `TOKEN_EXCHANGE_REVOKE_URL`, or the URL derived from `TOKEN_EXCHANGE_BASE_URL`/`TOKEN_EXCHANGE_REALM` or a `/token`-suffixed `TOKEN_EXCHANGE_TOKEN_URL`. The stored ciphertext is wiped in every case. If no revocation URL is configured or the IdP returns an error, a warning is logged (without secret or token values) and finalization continues without failing.
5. **User SSO logout**: Signing out of the browser SSO session does **not** invalidate an active Keycloak `offline_access` token; revocation happens explicitly when the delegation ends or is stopped/cancelled, or when the Keycloak Offline Session Max lifetime expires.

## Result Delivery

At chain end (inside `CancellationScope.nonCancellable`), `delegationWorkflow` follows a strict finalization order:

1. Capture the chain-end workspace snapshot (skipped if `workspace_lost` occurred so the previous snapshot stays intact) and release the workspace lease.
2. Set `resultFinalized = true` and populate `finalResult` in `delegationStatus` **before** calling the delivery activity, so the receiving Backstage action can verify finalization while the workflow is still running.
3. Call `deliverDelegationResult`, which exchanges a fresh Backstage user token for `owner`, verifies both the run's verified `initiator` and the token's `sub` claim match `owner`, and invokes `POST <DELEGATION_BACKSTAGE_BASE_URL>/api/<pluginId>/.backstage/actions/v1/actions/<actionId>/invoke` (defaults: `ai-chat` / `deliver-delegation-result`). Target Backstage URLs come strictly from orchestrator configuration (`DELEGATION_BACKSTAGE_BASE_URL`, `DELEGATION_BACKSTAGE_AUTH_URL`) and cannot be overridden by workflow input. That action is a non-destructive write (`destructive: false`) and requires write scope in the Backstage action scope gateway.
4. Call `revokeDelegationAuth` **after** delivery completes (or fails), so fallback queries remain possible while the offline token is promptly revoked.
5. Release or cancel the user's quota slot on `userQuotaWorkflow`.

## Chart values

The chart has no values for `DELEGATION_BACKSTAGE_BASE_URL`, `DELEGATION_BACKSTAGE_AUTH_URL`, `DELEGATION_RESULT_PLUGIN_ID`, `DELEGATION_RESULT_ACTION_ID`, or `DELEGATION_MAX_CONCURRENT_PER_USER`. Set them with `orchestrator.extraEnv`. Do not add keys that are absent from [`values.yaml`](../charts/temporal-code-agent/values.yaml).

```yaml
orchestrator:
  extraEnv:
    - name: DELEGATION_BACKSTAGE_BASE_URL
      value: http://backstage.backstage.svc:7007
    - name: DELEGATION_BACKSTAGE_AUTH_URL
      value: http://backstage.backstage.svc:7007/api/auth/keycloak-bearer/refresh
    - name: DELEGATION_RESULT_PLUGIN_ID
      value: ai-chat
    - name: DELEGATION_RESULT_ACTION_ID
      value: deliver-delegation-result
    - name: DELEGATION_MAX_CONCURRENT_PER_USER
      value: "2"
```

`DELEGATION_BACKSTAGE_AUTH_URL` defaults to `<DELEGATION_BACKSTAGE_BASE_URL>/api/auth/keycloak-bearer/refresh` when the base URL is set and the auth URL is omitted. Omit the auth URL entry unless you need a different address.

## Budgets

| Chart value | Environment variable | Built-in value |
|---|---|---|
| `delegation.maxSteps` | `DELEGATION_MAX_STEPS` | `10` |
| `delegation.maxToolCalls` | `DELEGATION_MAX_TOOL_CALLS` | `40` |
| `delegation.maxTokens` | `DELEGATION_MAX_TOKENS` | `500000` |
| `delegation.maxExecutionSeconds` | `DELEGATION_MAX_EXECUTION_SECONDS` | `7200` (2 hours) |

Each value is a positive integer or `unlimited`. It is the ceiling for every plan, and the default for a plan that does not set the limit. `limits` in the workflow input takes the same two forms. There, `unlimited` means "up to the ceiling". A change applies to delegations that start after the orchestrator restarts.

```yaml
delegation:
  maxTokens: unlimited
  maxToolCalls: 200
mcp:
  config:
    limits:
      maxCallsPerRun: unlimited
      maxRunBytes: unlimited
```

**The MCP gateway has its own limits for each run**, and the lower limit wins. The built-in values are 30 calls and 256 KiB of responses. When you raise `maxToolCalls`, also raise `maxCallsPerRun` and `maxRunBytes` for the gateway and for each upstream. See [MCP gateway limits](./mcp-gateway.md#limits).

`unlimited` removes the budget. These limits stay:

| Limit | Value | Reason |
|---|---|---|
| Tokens, tool calls, steps | 2,147,483,647 | The counters are 32-bit integers. |
| Execution time | 365 days | Largest value that the workflow uses for its timer. |
| One agent step | 30 minutes | Fixed. A long task needs more steps. |
| One workflow step | 23 hours | Fixed. |
| Approval wait, plan TTL | 24 hours, 8 hours | Fixed. They limit waiting, not work. |
| Run record between two steps | 24 hours of execution | The record holds the encrypted ticket of the user. The workflow renews it before each step. |
| Offline session of the user | Set in the identity provider | When the session ends, the delegation can no longer call tools as the user. |
| Workflow history | About 50,000 events | Temporal ends a workflow with a longer history. A delegation does not continue as new. |
| `codeAgentWorkflow` as a `workflow` step or a [publishing step](#publishing-steps) | 200,000 tokens for each attempt (`CODE_AGENT_MAX_TOKENS_PER_ATTEMPT`) | It is a separate workflow with its own limits. |

With `unlimited`, nothing in this service stops the cost of a delegation. Set a spending limit at your model provider.

## Settings

| Setting | Default | Reference |
|---|---|---|
| `DELEGATION_BACKSTAGE_BASE_URL` | Unset | [Configuration reference](./configuration.md#environment-variables) |
| `DELEGATION_BACKSTAGE_AUTH_URL` | `<DELEGATION_BACKSTAGE_BASE_URL>/api/auth/keycloak-bearer/refresh` | [Configuration reference](./configuration.md#environment-variables) |
| `DELEGATION_RESULT_PLUGIN_ID` | `ai-chat` | [Configuration reference](./configuration.md#environment-variables) |
| `DELEGATION_RESULT_ACTION_ID` | `deliver-delegation-result` | [Configuration reference](./configuration.md#environment-variables) |
| `DELEGATION_MAX_CONCURRENT_PER_USER` | `2` | [Configuration reference](./configuration.md#environment-variables) |
| `DELEGATION_MAX_STEPS`, `DELEGATION_MAX_TOOL_CALLS`, `DELEGATION_MAX_TOKENS`, `DELEGATION_MAX_EXECUTION_SECONDS` | `10`, `40`, `500000`, `7200` | [Budgets](#budgets) |

Back to the [documentation index](./README.md).
