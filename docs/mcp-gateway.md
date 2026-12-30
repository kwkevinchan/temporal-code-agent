# MCP Gateway

The orchestrator can expose `POST /mcp` (stateless MCP Streamable HTTP, protocol `2025-06-18`) on the same proxy listener as `/v1`. Each sandbox sees a single remote MCP server whose tools are namespaced as `<upstream>__<tool>`. The sandbox authenticates with its short-lived per-run bearer key; that key is never forwarded upstream, and sandboxes never hold upstream credentials.

Some upstream tools describe their input with a JSON Schema that refers back to an ancestor schema. Those cycles are rewritten before the tool is published to the agent: the schema the agent sees has no `$ref` left, and each nested position that would have looped is described with a short "Nested value ..." text. A schema with no cycle is published unchanged. Arguments from `tools/call` are forwarded to the upstream unchanged and checked there.

## Activation and URLs

The `/mcp` endpoint is disabled unless at least one of the following is configured:

- `MCP_UPSTREAMS_FILE` — path to a JSON config file (mounted automatically at `/etc/mcp/upstreams.json` when `mcp.enabled: true` in the Helm chart).
- `MCP_UPSTREAMS` — inline JSON config string (for Docker Compose or local runs only; setting both `MCP_UPSTREAMS_FILE` and `MCP_UPSTREAMS` fails startup).
- `REPO_ACCESS_ENABLED` — when on without upstream config, `/mcp` is still served and exposes only the built-in `request_repo_access` tool (see [Read-only repository access](./repository-access.md)).
- Delegation runs — when a run belongs to a delegation execution, `/mcp` is also served and automatically exposes the built-in `delegation_add_step` tool (calls are logged to `orchestrator_mcp_calls` with `upstream: null`; see [Delegation](./delegation.md#temporal-updates-and-queries)).

When none of those is active, `issueRunKey` omits `mcpUrl` and `POST /mcp` returns `404 mcp gateway is disabled` without checking the key.

HTTP behavior for `/mcp` (also accepts `/mcp/`, ignoring query strings):

- `202` — `notifications/initialized` notification accepted (empty body).
- `400` — JSON parse failure (`-32700`), batch request, or invalid JSON-RPC request (`-32600`).
- `401` — missing, invalid, or expired run key (`{ error: { message } }`).
- `404` — MCP gateway is disabled.
- `405` — HTTP method other than `POST` (includes `Allow: POST`).
- `413` — request body exceeds 1 MiB.
- Unknown JSON-RPC method returns HTTP `200` with JSON-RPC error `-32601`.

`MCP_PUBLIC_URL` (Helm: `mcp.publicUrl`) sets the URL handed to sandboxes. When unset, the orchestrator derives it by replacing a trailing `/v1` on `LLM_PUBLIC_URL` with `/mcp` (startup fails if `MCP_PUBLIC_URL` is unset and `LLM_PUBLIC_URL` does not end with `/v1`).

## Configuration schema

Unknown fields anywhere in the gateway document fail startup.

```json
{
  "limits": {
    "maxCallsPerRun": 30,
    "maxResponseBytes": 16384,
    "maxRunBytes": 262144,
    "timeoutMs": 10000
  },
  "access": {
    "default": "all",
    "byAction": {
      "temporal:start-workflow": ["docs", "knowledge"]
    },
    "unverified": []
  },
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

The `byAction` key `temporal:start-workflow` is the example action name. A delegation grant uses `temporal:start-workflow` by default.

### Upstream fields

- `name` (required): must match `^[a-z0-9][a-z0-9-]{0,31}$`. Because `__` separates `<upstream>__<tool>`, upstream names cannot contain underscores.
- `url` (required): `http://` or `https://` MCP Streamable HTTP endpoint.
- `tools` (required): allowlist of read-only tool names exposed from this upstream (each matching `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` without `__`). Tools not in `tools` or `writeTools` are hidden and uncallable.
- `writeTools` (optional, default `[]`): tool names treated as write operations in addition to any tool whose upstream MCP annotations declare `readOnlyHint: false` or `destructiveHint: true`.
- `writeApproval` (optional, default `"off"`): `"off"` or `"per-call"`. Any other value fails chart rendering and startup. **Always quote `"off"` in YAML** (`writeApproval: "off"`): unquoted `off` is parsed as boolean `false` in YAML 1.1 and rejected by the Helm chart.
- `limits` (optional): per-upstream overrides on top of document-level `limits`.
- `auth` (required): upstream authentication (`none`, `static`, or `token-exchange`).

## Upstream authentication modes

### 1. `none` (unauthenticated upstream)

Sends no `Authorization` header to the upstream. May be granted to both verified runs and `access.unverified` runs.

```yaml
mcp:
  enabled: true
  config:
    access:
      default: [notes]
      unverified: [notes]
    upstreams:
      - name: notes
        url: http://notes.internal.svc:8443/mcp
        tools: [search, read_note]
        auth:
          type: none
```

### 2. `static` (shared bearer token from a Kubernetes Secret)

Sends `Authorization: Bearer <token>` using an environment variable named by `auth.tokenEnv` (matching `^[A-Z_][A-Z0-9_]*$`). Startup fails if that variable is unset or blank.

Create the Kubernetes Secret first, then map the environment variable name under `mcp.staticTokens` so the chart injects a `secretKeyRef` into the orchestrator pod:

```sh
kubectl -n code-agent create secret generic mcp-docs \
  --from-literal=token='replace-with-upstream-token'
```

```yaml
mcp:
  enabled: true
  staticTokens:
    MCP_TOKEN_DOCS:
      secretName: mcp-docs
      key: token
  config:
    access:
      default: [docs]
      unverified: []
    upstreams:
      - name: docs
        url: https://mcp.example.com/mcp
        tools: [search]
        writeApproval: "off"
        auth:
          type: static
          tokenEnv: MCP_TOKEN_DOCS
```

### 3. `token-exchange` (initiating user's identity)

In single-stage mode, refreshes the initiating user's Keycloak token from the ticket when needed and exchanges it for the upstream `audience` (RFC 8693, optional `scope`). With `twoStageExchange: true` (optional `backstageAuthUrl`), refreshes the user's Keycloak token when needed and sends it directly to Backstage's `keycloak-bearer` refresh endpoint for a Backstage user token (`audience` is still required by the schema).

Requires `tokenExchange.enabled: true` (`TOKEN_EXCHANGE_ENABLED=true`); leaving `tokenExchange.enabled: false` fails both Helm chart rendering and orchestrator startup. Because `token-exchange` acts as a user, it cannot be listed in `access.unverified`. See [Token exchange](./token-exchange.md) for the Keycloak, Secret, and Backstage setup steps.

```yaml
tokenExchange:
  enabled: true
  existingSecret: keycloak-orchestrator
  clientId: orchestrator
  tokenUrl: https://keycloak.example.com/realms/example/protocol/openid-connect/token
  keySecret: token-exchange-key
  keySecretKey: TOKEN_EXCHANGE_KEY

mcp:
  enabled: true
  config:
    access:
      default: [knowledge]
      unverified: []
    upstreams:
      - name: knowledge
        url: http://backstage.backstage.svc:7007/api/mcp-actions/v1/code-agent-knowledge
        tools:
          - knowledge.search
          - knowledge.get_doc_outline
          - knowledge.read_section
        auth:
          type: token-exchange
          audience: orchestrator
          twoStageExchange: true
```

## Upstream access rules (`access`)

Which upstreams a run may call is determined by orchestrator configuration (not grant claims) along two axes:

1. **Grant verification (`default`, `byAction`, `unverified`)**:
   - **Verified grant**: the run's initiator is `grant.requestedBy`. The run receives `access.byAction[<grant action>]` when configured (the Backstage grant verifier accepts action `temporal:start-workflow`, and a delegation grant uses `temporal:start-workflow` by default), or `access.default` otherwise (an array of upstream names or `"all"`).
   - **Unverified run** (`ALLOW_UNVERIFIED_RUNS=true`, such as CI revise triggers): there is no trusted initiator (`input.delegation.requestedBy` is caller-supplied and ignored). The run receives `access.unverified` (default `[]`). `access.unverified` may only reference `none` or `static` upstreams; naming a `token-exchange` upstream there fails startup.
   - If `access` is omitted entirely, verified runs receive `"all"` and unverified runs receive `[]`. Referencing an unknown upstream name fails startup.
2. **Run trigger (`user`, `model`, or `automatic`)**:
   - `user` and `model` come exclusively from a validated encrypted user ticket's protected JWE header; any run without an accepted ticket has trigger `automatic`.
   - Calling a `token-exchange` upstream from a run without a verified grant (no `initiator`) returns `This run was triggered automatically and has no user identity, so upstream "<name>" cannot be used.` and logs outcome `denied`.
   - Calling a `token-exchange` upstream from a verified run that has no accepted ticket (`trigger: "automatic"`, for example when token exchange is off on the chat side), or from a `user` or `model` run whose ticket was cleared after a re-login timeout, returns `This run has no user authorization, so upstream "<name>" cannot be used.`

Run-level MCP context (`trigger`, `initiator`, `verified`, `upstreams`, `extra.ticket`, `extra.reauthRequired`, `extra.writeApprovals`) is stored insert-once (`ON CONFLICT DO NOTHING`) in `orchestrator_runs` when `issueRunKey` runs, never on the run key itself. Reissuing a key after a wait extends the row's expiry without altering identity, upstream permissions, ticket state, or approval state (`orchestrator_mcp_runs` is read only as a legacy fallback).

## Limits and the call log

### Limits

| Limit | Built-in default | Hard ceiling | Scope |
|---|---|---|---|
| `maxCallsPerRun` | `30` | `10000` or `unlimited` | Document-level caps total calls across all upstreams; upstream-level caps calls to that upstream. |
| `maxResponseBytes` | `16384` (16 KiB) | `8388608` (8 MiB) | Maximum upstream response payload for a single `tools/call`. |
| `maxRunBytes` | `262144` (256 KiB) | `33554432` (32 MiB) or `unlimited` | Cumulative response bytes per run (document-wide and/or per upstream). |
| `timeoutMs` | `10000` (10 s) | `120000` (120 s) | Per-call upstream HTTP timeout. |

- Call and byte usage are summed from `orchestrator_mcp_calls`, so revoking and reissuing a run key does not reset quotas.
- If a run has a positive integer cap set in `orchestrator_runs.extra.runMaxCalls` (for example, the remaining budget of a delegation chain), the effective per-run call cap is `Math.min(maxCallsPerRun, runMaxCalls)`.
- Forwarded calls (`success`, `error`, `timeout`, in-flight `pending`, and `over_limit` where an upstream response exceeded `maxResponseBytes`) count toward `maxCallsPerRun` and `maxRunBytes`. Pre-flight rejections (`blocked`, `denied`, and `over_limit` with `bytes = 0`) are logged without consuming quota. `tools/list` does not consume quota, and a failing upstream during `tools/list` is logged and skipped so remaining tools still load.
- On PostgreSQL, `pg_advisory_xact_lock(hashtextextended(run_id, 0))` serializes `pending` row insertion across orchestrator replicas so concurrent calls cannot exceed `maxCallsPerRun` (two simultaneous in-flight responses can together cross `maxRunBytes`, and both are recorded). Exceeding a limit returns a normal MCP tool error (`isError: true`) without crashing the run.

### Call log (`orchestrator_mcp_calls`)

Every `tools/call` attempt writes one row to `orchestrator_mcp_calls` and is retained for **30 days**:

- **What is stored**: `run_id`, `initiator`, `upstream`, `tool`, redacted and truncated `params` (up to `4000` characters), `result_count` (upstream content items, or `0` for gateway-generated errors), response `bytes`, `duration_ms`, and `outcome` (`success | blocked | over_limit | timeout | error | denied`).
- **What is never stored**: `redactText` scrubs exact known secrets (the sandbox run key, `static` upstream tokens, and tokens tracked by `TokenExchangeService`—user access/refresh tokens and exchanged Keycloak or Backstage tokens), JWTs (`eyJ...`), `Bearer <token>` values, and strings matching known secret token prefixes (`sk`, `rk`, `ghp`, `gho`, `github_pat`, `xox[baprs]`, `AKIA`) before writing to the call log, approval records, or error messages returned to the sandbox.

## Untrusted results and write tools

### Untrusted output wrapping

Every text item returned by an upstream tool is wrapped with a one-line data-only notice and `<untrusted-content source="<upstream>__<tool>">...</untrusted-content>`. Any `<untrusted-content` or `</untrusted-content` marker inside the upstream payload is neutralized with a zero-width character so it cannot close the wrapper early. Non-text MCP content items (such as images or binary blobs) are dropped and replaced with `[non-text content omitted (<type>)]`.

### Write-tool classification and `writeApproval`

A tool is classified as a **write tool** when:

- Its name is listed in the upstream's `writeTools`, **or**
- The upstream server's `tools/list` annotations explicitly set `readOnlyHint: false` or `destructiveHint: true` (omitted annotations are treated as read-only).

In all cases, a tool must still appear in `tools` or `writeTools` to be listed or callable; an unallowlisted write tool remains hidden.

- **`writeApproval: "off"` (default)**: write tools on that upstream are omitted from `tools/list` and blocked on `tools/call` (`Tool "<name>" is a write tool, and this upstream does not allow write tools.`, logged as `blocked`, zero budget used). Remember to quote `"off"` in YAML (`writeApproval: "off"`).
- **`writeApproval: "per-call"`**: write tools are listed as `<upstream>__<tool>`, and every distinct invocation requires a fresh human approval.

### Per-call write approval lifecycle

1. **Recording the request**: when the agent calls a write tool on a `"per-call"` upstream, the gateway does not forward the call or block the HTTP request. It records a pending entry on `orchestrator_runs.extra.writeApprovals` (`id`, `upstream`, `tool`, redacted `arguments`, `argsHash`, `requestedAt`, `status: "pending"`), logs the attempt as `blocked` (zero budget), and returns:
   `Approval requested for "<upstream>__<tool>". End this round now; the call will run after a person approves it.`
   - Matching uses `argsHash` (SHA-256 of the canonical JSON of the **original, unredacted** arguments), so two calls differing only inside a redacted token or identifier require separate approvals.
   - Each redaction on an approval record reads `[redacted: N characters hidden]`, so the approver knows how much is out of sight.
   - Redacted arguments on an approval record are not truncated: if the redacted JSON exceeds `4000` characters, the call is refused without recording. Each run allows at most `16` pending write-approval requests at once; duplicate calls with identical `(upstream, tool, argsHash)` while already pending reuse the existing entry.
2. **Waiting for a human**: when the `researcher` or `coder` round finishes with pending requests, the workflow revokes the run key, upserts `ApprovalPending = true` (and `ApprovalGroups` when `approvers` is set), and exposes the pending calls (upstream, tool, redacted arguments, and instructions) via `pendingQuestion` (`reason: "write_approval"`).
3. **Approving, rejecting, or stopping**:
   - **Approve via `humanAnswer`**: send `humanAnswer` whose whole `answer` is `approve`, `approved`, `yes`, `ok`, `lgtm`, `核准`, `同意`, `好`, `可以`, or `沒問題` (case-insensitive; surrounding whitespace and trailing periods or exclamation marks are ignored). A longer reply such as `yes, go ahead` does not approve. Every pending request captured for that wait moves to `approved`.
   - **Reject via `humanAnswer` (run continues)**: send `humanAnswer` with any other non-empty text (for example `no` or `reject: target staging instead`). Every pending request captured for that wait moves to `rejected` with the trimmed reply as `reason` (along with optional self-reported `answeredBy`), a new run key is issued, and the agent runs another round informed that the calls were rejected and why. Waiting past `humanAnswerTimeoutHours` (default 12 hours) similarly rejects the pending requests with `timed out waiting for approval` and continues the run.
   - **Stop via `stopRun` (run ends)**: sending `stopRun`—including clicking the **Stop** button (the reject action in [`examples/backstage/entities.yaml`](../examples/backstage/entities.yaml)) in the Backstage Temporal Approval Drawer—ends the workflow run immediately without pushing and **does not** mark pending write-approval rows approved or rejected. To reject a write call from the Approval Drawer while keeping the run alive, enter a non-approval reply in the drawer and click **Send reply** (`humanAnswer`).
4. **Executing the approved call**: on the next round (using the same sandbox), the prompt names the approved calls and instructs the agent to invoke them again with the exact same arguments. The gateway reserves the call quota first, consumes the single `approved` entry (`status: "used"`), and forwards the call once (still wrapping the response as untrusted content). If a call is rejected by `maxCallsPerRun` or `maxRunBytes`, its approval remains unused. Calling the same tool again later—even with identical arguments—requires a new approval. `extra.writeApprovals` retains all `pending` and `approved` entries plus the most recent `20` settled (`used` or `rejected`) entries.

## Settings

| Setting | Default | Reference |
|---|---|---|
| `MCP_UPSTREAMS_FILE` | Unset | [Configuration reference](./configuration.md#environment-variables) |
| `MCP_UPSTREAMS` | Unset | [Configuration reference](./configuration.md#environment-variables) |
| `MCP_PUBLIC_URL` | `LLM_PUBLIC_URL` with a trailing `/v1` replaced by `/mcp` | [Configuration reference](./configuration.md#environment-variables) |
| `<MCP_STATIC_TOKEN_ENV>` | Required for each `static` upstream | [Configuration reference](./configuration.md#environment-variables) |

`mcp.enabled` defaults to `false`. A static upstream names its own bearer variable (`auth.tokenEnv`). The configuration reference shows that pattern as `<MCP_STATIC_TOKEN_ENV>`.

Back to the [documentation index](./README.md).
