# MCP gateway

The orchestrator can expose `POST /mcp` (MCP Streamable HTTP, no session) on the same proxy as `/v1`. The sandbox sees one remote MCP server. Its tools are named `<upstream>__<tool>`. The run key is the only credential the sandbox holds; it is never forwarded upstream.

The gateway is off unless `MCP_UPSTREAMS_FILE` (a path, what the chart mounts) or `MCP_UPSTREAMS` (inline JSON) is set, or `REPO_ACCESS_ENABLED` is on. Setting both upstream variables is an error. When none of those is set, sandboxes are not given an `mcpUrl` and `POST /mcp` returns 404 `mcp gateway is disabled` without checking the key. With repository access on and no upstream config, `/mcp` is still served and lists only `request_repo_access`. `MCP_PUBLIC_URL` is the URL handed to sandboxes. If it is unset, a trailing `/v1` on `LLM_PUBLIC_URL` is replaced with `/mcp`.

## Config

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

`token-exchange` (`audience`, optional `scope`, optional boolean `twoStageExchange` and optional `backstageAuthUrl` for Backstage upstreams that exchange the run's Keycloak token for a Backstage user token) is guarded by the master switch `TOKEN_EXCHANGE_ENABLED` (default `false`; Helm `tokenExchange.enabled`). With the switch off, a config that has a `token-exchange` upstream fails startup with an error that names the variable. With it on, both single-stage and `twoStageExchange: true` upstreams are served. See [Token exchange](./token-exchange.md).

## Which upstreams a run may call

This comes from orchestrator config, not from the grant. Grant claims are a fixed set of strings in the grant library; adding a claim would need a new release of that library, so the grant is unchanged.

Two separate things decide what a run may do:

- **Whether the grant was verified** decides the initiator and the access list. With a verified grant the initiator is its `requestedBy` and the run gets `access.byAction[<grant action>]` when present, otherwise `access.default` (a list of upstream names or `"all"`). The grant verifier only accepts grants for its configured action (`temporal:start-workflow`), so that is the action every verified run has. Without a verified grant (`ALLOW_UNVERIFIED_RUNS`, CI or review triggers) there is no initiator: `aiChat.requestedBy` on the input is caller-supplied and is never used as the initiator. Those runs get `access.unverified`, which defaults to none and may only name upstreams whose auth does not act as a user (`static`, `none`); naming a `token-exchange` upstream there fails startup.
- **The trigger** (`user`, `model` or `automatic`) decides whether auth that acts as the user may be used. `user` and `model` come only from the encrypted ticket's protected header. A run without a valid ticket is `automatic`. An `automatic` call to a `token-exchange` upstream returns `This run was triggered automatically and has no user identity, so upstream "<name>" cannot be used.` and is logged as `denied`. A `user` or `model` run whose ticket cannot be used returns `This run has no user authorization, so upstream "<name>" cannot be used.` `resolveTrigger` in `mcp/runContext.ts` is the one place the trigger is computed.

A name that is not a configured upstream fails startup. Omitted `access` means verified runs get every upstream and unverified runs get none.

The gateway reads run-level context only through `RunContextSource.get(runId) -> { initiator, verified, trigger, upstreams }`. That is backed by `orchestrator_runs` (trigger, initiator, verified, upstream list, accumulated token usage, waiting metadata, expiry, and `extra`). `extra.ticket` is the encrypted user ticket (ciphertext only). `extra.reauthRequired` is set when the initiator must sign in again. `extra.writeApprovals` is the list of write-tool approval requests; the arguments on each request are redacted and are never a plaintext token. `issueRunKey` registers the row insert-once (`ON CONFLICT DO NOTHING`), so a later key reissue does not change initiator, verified, the upstream list, the trigger, the ticket, or the approval list. Reissuing a key extends the row's expiry to cover the new key TTL and never shortens it. Rows written before this table existed may still sit in `orchestrator_mcp_runs`; the gateway reads those as a fallback and the old table is not dropped. Nothing about MCP is stored on the run key. `issueRunKey` adds `mcpUrl` to the activity result when the run has an upstream the gateway can serve, and also when repository access is enabled, even if no upstream is servable. A run that does not pass MCP context still gets no `mcpUrl`. A question's answer text is not stored on the run table. A write-approval decision stores only the status, an optional reason, and `answeredBy` when the signal included it. Plaintext tokens are not stored on the run row, in workflow history, or in the call log.

## Limits and the call log

Call and byte totals are derived from `orchestrator_mcp_calls`, not from the run key, so reissuing a key does not reset them. A forwarded call (`success`, `error`, `timeout`, an in-flight `pending` row, and `over_limit` when the response itself was too large) counts as one call. `blocked`, `denied`, and `over_limit` with `bytes = 0` (rejected before the call) are logged and do not count. Bytes are the sum of the `bytes` column on the counted rows.

Postgres takes `pg_advisory_xact_lock(hashtextextended(run_id, 0))` and inserts the `pending` row before the upstream call, so two replicas cannot both pass the call cap. The lock is not held for the whole call: two in-flight responses can together pass the byte cap, and the one that lands second is still recorded. The memory store serializes the same check per run id. Exceeding a limit returns a tool error (`isError: true`) and the run continues. `tools/list` does not spend the budget. One upstream failing `tools/list` is skipped and logged; the rest of the list is still returned.

The call log keeps one row per `tools/call`, including denied and blocked calls: run, initiator, upstream, tool, params, result count (upstream content items, or 0 when the gateway produced the result), bytes, duration ms, and outcome `success | blocked | over_limit | timeout | error | denied`. Params are redacted (the run key, the static token, bearer tokens, JWTs, and obvious token prefixes) and then truncated. Rows older than 30 days are deleted by the same sweep as the other stores. Tokens are not written to the log or to errors returned to the sandbox.

## Untrusted results and write tools

Text from an upstream is wrapped as `<untrusted-content source="<upstream>__<tool>">` with a one-line notice that it is data, not instructions. A marker inside the body is neutralized so it cannot close the wrapper early. Non-text content is dropped and replaced with `[non-text content omitted (<type>)]`.

Write tools stay off unless that upstream sets `writeApproval` to `"per-call"`. A tool is a write when it is named in `writeTools`, or when the upstream annotations set `readOnlyHint: false` or `destructiveHint: true`. Missing annotations are not treated as a write. A tool is listed or callable only when its name is in `tools` or `writeTools`; an annotation write that is in neither stays hidden.

With `"off"` (the default, including when the field is omitted), write tools are not listed and are not forwarded. The call returns `Tool "<name>" is a write tool, and this upstream does not allow write tools.` and is logged as `blocked`. It does not count toward the call or byte budget.

With `"per-call"`, that upstream's write tools are listed under the usual `<upstream>__<tool>` name. A call is not forwarded and does not wait inside the tool call. The gateway records one pending request on the run row (`extra.writeApprovals`: id, upstream, tool, arguments, `argsHash`, `requestedAt`, status `pending`) and returns `Approval requested for "<upstream>__<tool>". End this round now; the call will run after a person approves it.` The call is logged as `blocked` and does not count toward the budget. Arguments are stored redacted the same way as call-log params, for display only. Matching uses `argsHash`, the SHA-256 of the canonical JSON of the original arguments, so two calls whose arguments differ only inside a redacted span (for example `skeleton-service` and `sky-payments-prod`) are different calls and each needs its own approval. The redacted arguments are not truncated: a redacted record longer than 4000 characters is refused and not stored. A run keeps at most 16 pending requests; a further distinct call is refused with a message that it was not recorded. The same upstream, tool, and arguments, while a request is still pending, return the approval-requested message again and do not add a second row.

After the agent round (researcher and coder), the workflow reads those pending requests. If any are pending, the run waits on the same human-wait kind as a question: search attribute `ApprovalPending` is true, and `approvers` are copied to `ApprovalGroups`. The run key is revoked for the wait and reissued when it ends. `pendingQuestion` uses reason `write_approval` and lists each call (upstream, tool, redacted arguments) together with how to approve or reject. The timeout is `humanAnswerTimeoutHours` (default 12).

`humanAnswer` approves every pending request captured for that wait only when the answer text, trimmed, starts with an approval word: `approve`, `approved`, `yes`, or `ok` in any case, or 「核准」 or 「同意」. An English word must be the whole reply or be followed by whitespace or punctuation, so `okay` or `yesterday` do not approve. Everything else rejects the requests, and the trimmed reply is the reason, for example `no`, `please don't`, or `reject: not now`. `answeredBy` is recorded when the signal includes it (it is self-reported). `stopRun` keeps its meaning and ends the run; it does not mark the rows approved or rejected. The approval drawer's approve button sends `humanAnswer` and its reject button sends `stopRun`, so the drawer's approve button approves only when its reply text starts with an approval word. A timeout rejects the pending requests with the reason `timed out waiting for approval` and the run continues.

The next round uses the same sandbox. When the calls were approved, the round input names each one and tells the agent to call it again with the same arguments. The gateway then forwards that exact call once, marks the approval `used`, and counts it toward the limits. The call budget is reserved before the approval is consumed, so a call refused by the call or byte limit keeps its approval. The result is still wrapped as untrusted content. A later call with the same arguments needs a new approval. Different arguments need their own approval. When the calls were rejected, the round input includes the reason and says the calls were not approved. The researcher runs this extra round too; without a write-approval wait it still ends after its round (unless a re-login renewed it). A human question in the same round is handled after the write-approval wait. A re-login that is also pending is handled first. A renewed sign-in still skips a question from that round.

`classifyTool` returns `allow` for a write only when the caller has already consumed one unused approval for those exact arguments. `"off"` never does that. Tokens are not written to the approval record, the call log, or the tool result. `extra.writeApprovals` keeps every pending and approved entry, and only the last 20 used or rejected entries.

## Chart

`mcp.enabled` defaults to false. When true, `mcp.config` is rendered into a ConfigMap mounted at `/etc/mcp/upstreams.json`, `MCP_UPSTREAMS_FILE` is set, `mcp.publicUrl` becomes `MCP_PUBLIC_URL` when non-empty, and each `mcp.staticTokens` entry is an env var from an existing Secret. `charts/temporal-code-agent/ci/mcp-gateway-values.yaml` is an example render, not a default. A sample that points at a Backstage MCP actions server lives in `examples/backstage/mcp-gateway.md`.

Backstage as an upstream: Backstage's `externalAccess` (jwks) treats a token exchanged from Keycloak as an external service principal, not as a user. To call Backstage as the initiating user, use `token-exchange` with `"twoStageExchange": true` and the Backstage keycloak-bearer provider module; see [Token exchange](./token-exchange.md). With `static` or `none`, Backstage results are not filtered per user.
