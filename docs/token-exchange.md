# Token exchange (off by default)

Token exchange lets the orchestrator call MCP upstreams on behalf of the Backstage user who initiated a run, using OAuth 2.0 Token Exchange (RFC 8693) and an optional second exchange for a Backstage user identity token (`twoStageExchange: true`). Sandboxes never receive user tickets, Keycloak tokens, or Backstage tokens.

## Master switch (`TOKEN_EXCHANGE_ENABLED`)

Token exchange is controlled by `TOKEN_EXCHANGE_ENABLED` (default `false`; Helm: `tokenExchange.enabled: false`).

- **When off (`false`)**:
  - Only `none` and `static` MCP upstreams are accepted. Any upstream with `auth.type: "token-exchange"` fails Helm chart rendering (`_helpers.tpl`) and fails orchestrator startup (`loadMcpGatewayConfig`).
  - Any `delegation.ticket` passed in workflow input is ignored without decryption and never stored; the orchestrator logs a single warning (`token exchange is disabled; ignoring the user ticket`) without logging ticket contents, and the run proceeds as `automatic`.
- **When on (`true`)**:
  - Every required `TOKEN_EXCHANGE_*` setting below is validated before the orchestrator opens network connections; missing or malformed values fail startup immediately.
  - Backstage AI Chat passes an encrypted JWE user ticket (`delegation.ticket`) in the trusted envelope argument inside `delegation` alongside `requestedBy`, `approvedBy`, and `grant`. The orchestrator accepts the ticket only when the grant was verified, the protected header's `workflowId` and `requestedBy` match the run, a refresh token is present, and the protected header's `exp` intake deadline has not passed.
  - `exp` on the JWE header is an **intake deadline only** (checked once on workflow start or `reauth` update receipt). Once accepted, only the JWE ciphertext is stored on `orchestrator_runs.extra.ticket` (never plaintext access or refresh tokens), and the orchestrator renews the access token with the refresh token across the lifetime of the run.
  - Before each `token-exchange` tool call, the orchestrator refreshes the user access token when it expires within 60 seconds (serialized per run via a PostgreSQL `FOR UPDATE` row lock or in-memory mutex), exchanges it for the upstream `audience` (and optional `scope`), caches the exchanged token in memory per `(runId, upstream)` until 60 seconds before expiry (except in offline delegation mode with `offlineDelegation: true`, which forces a fresh exchange on every call without cross-call caching), and sends `Authorization: Bearer <token>`.
  - In single-stage RFC 8693 exchange, if the token endpoint returns `invalid_grant`, `invalid_token`, or `invalid_request`, the orchestrator first forces one token refresh retry and re-attempts the exchange; it marks `reauthRequired` only if the IdP still rejects the retry with `invalid_grant` or `invalid_token`.

## Required settings

| Environment variable | Helm chart value | Description |
|---|---|---|
| `TOKEN_EXCHANGE_ENABLED` | `tokenExchange.enabled` | Set to `true` to enable token exchange (default `false`). |
| `TOKEN_EXCHANGE_KEY` | `tokenExchange.keySecret`, `tokenExchange.keySecretKey` | Base64- or base64url-encoded 32-byte symmetric encryption key shared with Backstage AI Chat to seal and open user tickets. |
| `TOKEN_EXCHANGE_TOKEN_URL` | `tokenExchange.tokenUrl` | Full OAuth 2.0 / OIDC token endpoint URL. Alternatively, set both `TOKEN_EXCHANGE_BASE_URL` (`tokenExchange.baseUrl`) and `TOKEN_EXCHANGE_REALM` (`tokenExchange.realm`). |
| `TOKEN_EXCHANGE_REVOKE_URL` | `tokenExchange.revokeUrl` | Optional OAuth 2.0 token revocation endpoint URL override. By default only offline tokens (JWT `typ: "Offline"`) are revoked and any other token is left alone with a warning; `TOKEN_EXCHANGE_REVOKE_OPAQUE` also revokes a token with no readable `typ`. Derived automatically from `TOKEN_EXCHANGE_BASE_URL`/`TOKEN_EXCHANGE_REALM` or from a `TOKEN_EXCHANGE_TOKEN_URL` ending in `/token`. If it cannot be derived and is unset, startup logs a warning (without blocking startup) and revocation is skipped with a warning. Revocation errors are logged as warnings without leaking tokens or secrets and do not block run finalization. |
| `TOKEN_EXCHANGE_REVOKE_OPAQUE` | `tokenExchange.revokeOpaque` | Set to `true` to also revoke a refresh token that has no readable `typ`, such as an opaque token (default `false`). A token with `typ: "Refresh"` is never revoked. |
| `TOKEN_EXCHANGE_CLIENT_ID` | `tokenExchange.clientId` | Keycloak client ID shared between Backstage AI Chat and the orchestrator. |
| `TOKEN_EXCHANGE_CLIENT_SECRET` | `tokenExchange.existingSecret`, `tokenExchange.clientSecretKey` | Keycloak client secret for `TOKEN_EXCHANGE_CLIENT_ID`, loaded from a Kubernetes Secret. |
| `TOKEN_EXCHANGE_REFRESH_INTERVAL` | `tokenExchange.refreshIntervalSeconds` | Optional interval between background refreshes while a run waits (default `600` seconds / 10 minutes; accepts bare seconds or `ms`, `s`, `m`, `h`; minimum `1s`). |

## Step-by-step setup

1. **Configure the shared Keycloak client**:
   - Backstage AI Chat and the orchestrator must share the **same** confidential Keycloak client (`TOKEN_EXCHANGE_CLIENT_ID` and `aiChat.delegation.offlineAuth.clientId`), because Keycloak only allows the client that issued a refresh token to refresh it.
   - Delegated runs obtain that refresh token with OAuth 2.0 Authorization Code and PKCE. Register the redirect URI on the client. The default is `<backend.baseUrl>/api/ai-chat/delegations/oauth/callback` (`aiChat.delegation.offlineAuth.redirectUri`). The default read scopes are `openid`, `offline_access`, `backstage-actions:read`, and `backstage-actions:deliver`. A confirmed plan that writes also requests `backstage-actions:write`. AI Chat seals only the offline refresh token into the ticket.
   - On that client, enable **Standard token exchange** and set **Allow refresh token in Standard Token Exchange** (Advanced tab) to **Same session** for single-stage RFC 8693 exchange.
   - **Keep realm `Revoke Refresh Token` disabled**: in Keycloak Realm Settings → Tokens, **Revoke Refresh Token** must stay **OFF** when running delegation workflows. When a parent delegation invokes a child workflow, both share the same offline refresh token; enabling **Revoke Refresh Token** invalidates the parent's refresh token as soon as the child refreshes it (`invalid_grant`), causing final result delivery and end-of-chain token revocation to fail.
   - **Add a self audience mapper on the exchange client**: add an OIDC **Audience** protocol mapper on the exchange client with **Included Client Audience** set to that same client ID. Keycloak includes a requested `audience` in `aud` only when the client's own token mappers permit it; without this self audience mapper, a token exchange for that audience fails with `400 invalid_request` (`Requested audience not available`), and Backstage `keycloak-bearer` rejects the access token because its `aud` claim does not contain the client ID.
2. **Create Kubernetes Secrets for the client secret and ticket encryption key**:
   - Store the Keycloak client secret in a Secret referenced by `tokenExchange.existingSecret` (default key `TOKEN_EXCHANGE_CLIENT_SECRET`). Set the same client id and secret on `aiChat.delegation.offlineAuth.clientId` and `aiChat.delegation.offlineAuth.clientSecret`.
   - Generate a 32-byte random key (`openssl rand -base64 32`), store it in a Secret referenced by `tokenExchange.keySecret` (default key `TOKEN_EXCHANGE_KEY`), and set the same value as `aiChat.delegation.offlineAuth.encryptionKey`. AI Chat seals `{ refreshToken }` as a compact JWE (`alg: dir`, `enc: A256GCM`). The orchestrator opens that ticket with `TOKEN_EXCHANGE_KEY`.
3. **Register Temporal search attributes and allowed updates**:
   - Register `ReauthPending` (`Bool`) on the Temporal namespace (alongside `ApprovalPending` and `ApprovalGroups`).
   - Add `reauth` (alongside `humanAnswer` and `stopRun`) to `temporal.control.allowedUpdates` in Backstage `app-config.yaml`.
4. **Configure Backstage `keycloak-bearer` (for Backstage upstreams only)**:
   - Install `@kwkevinchan/backstage-plugin-auth-backend-module-keycloak-bearer-provider` and configure `audience` and required `authorizedParties` (see [Two-stage Backstage token exchange](#two-stage-backstage-token-exchange) below).
5. **Enable the switches and upstreams**:
   - Install `@temporal-code-agent/auth-keycloak` on the orchestrator (included in the container image and loaded automatically at runtime when `TOKEN_EXCHANGE_ENABLED=true`).
   - Set `tokenExchange.enabled: true` (`TOKEN_EXCHANGE_ENABLED=true`) together with `clientId`, `existingSecret`, `keySecret`, and `tokenUrl` (or `baseUrl` + `realm`), and configure each upstream's `auth: { type: token-exchange, audience: ... }`.
   - On Backstage AI Chat, set `aiChat.delegation.enabled: true` and `aiChat.delegation.offlineAuth.enabled: true`. Delegation stays inactive unless both are true. It also stays inactive when Backstage dynamic client registration or client ID metadata documents are enabled, or when no workflow client is configured.

## Two-stage Backstage token exchange

Backstage's built-in `externalAccess` (`jwks`) authenticates an externally exchanged JWT as a service principal rather than an individual user, which bypasses per-user Backstage Catalog and TechDocs read permissions. Calling a Backstage MCP server (such as `@kwkevinchan/backstage-plugin-ai-chat-backend-module-knowledge`) **as the initiating user** requires two-stage exchange:

1. **Upstream configuration (`twoStageExchange` and `backstageAuthUrl`)**:
   - Set `"twoStageExchange": true` on the `token-exchange` upstream, with `"audience"` set to the Keycloak exchange client ID (`audience` is required by the gateway config schema, though the orchestrator does not run an RFC 8693 exchange for it in two-stage mode).
   - A delegated ticket holds an offline refresh token. Stage 1 refreshes that token with the same Keycloak client that issued it. No RFC 8693 exchange runs for a two-stage upstream. Stage 2 sends the refreshed Keycloak access token as `Authorization: Bearer` to `GET <backstageAuthUrl>` and receives a short-lived Backstage user token. That Backstage token is cached per run in memory until 60 seconds before expiry, redacted from logs and output, and dropped when the run finishes. A delegated run sets `offlineDelegation: true`, which forces a fresh refresh on every call and does not keep a cross-call cache.
   - `backstageAuthUrl` is optional and defaults to `<upstream url origin>/api/auth/keycloak-bearer/refresh`.
2. **Backstage `auth.providers.keycloak-bearer` configuration**:
   - Set `audience` strictly to the dedicated Keycloak exchange client ID (for example `orchestrator`).
   - Set **`authorizedParties` (required)** to a list containing only that exchange client ID so Backstage verifies the JWT `azp` claim and rejects tokens minted for other clients.
   - The exchange client's **self audience mapper** (Step 1) must be present so the refreshed access token is allowed for that client. Without it, `keycloak-bearer` rejects the token and Stage 2 does not run.
3. **In-cluster routing and blocking `/api/auth/keycloak-bearer/refresh` externally**:
   - Point the upstream `url` (or `backstageAuthUrl`) at Backstage's **in-cluster Kubernetes Service address** (for example `http://backstage.backstage.svc:7007/api/mcp-actions/v1/code-agent-knowledge`), and block `/api/auth/keycloak-bearer/refresh` on your external Ingress or API Gateway so external callers cannot hit the bearer-exchange endpoint.
   - Because `backstageAuthUrl` defaults to `<upstream origin>/api/auth/keycloak-bearer/refresh`, configuring `url` with Backstage's public external URL without overriding `backstageAuthUrl` routes the orchestrator's Stage 2 request through external Ingress and gets it blocked by your own path rule.
   - Kubernetes `NetworkPolicy` operates on IP addresses and ports (L3/L4) and **cannot filter HTTP paths**; use `NetworkPolicy` only if you want to restrict which pods can connect to the Backstage Service port.

See [`examples/backstage/mcp-gateway.md`](../examples/backstage/mcp-gateway.md) for a complete end-to-end sample.

## Re-login wait and `ReauthPending`

When a refresh token is rejected by the identity provider (HTTP `400` or `401` with OAuth error `invalid_grant` or `invalid_token`), the tool call does not block or crash the run:

1. The gateway sets `orchestrator_runs.extra.reauthRequired = { upstream, at }` and returns the tool message `Authorization expired; the initiator must sign in again to continue.` (Transient network errors, 10-second request timeouts, HTTP `5xx` responses, or other token endpoint errors are **not** treated as expired authorization; they return a temporary-unavailable tool error without setting `reauthRequired`.)
2. After the current `researcher` or `coder` round finishes, a `user` or `model` run enters the **re-login wait**:
   - Search attribute `ReauthPending` (`Bool`) is upserted to `true` on enter and `false` on leave (distinct from `ApprovalPending`; governed by `UPSERT_SEARCH_ATTRIBUTES`).
   - Query `pendingReauth` returns `{ upstream, at }` while waiting (`undefined` otherwise).
   - Update `reauth` accepts `{ ticket }` (new JWE ciphertext). The Temporal Update validator rejects malformed or out-of-state payloads before they enter workflow history. A ticket whose protected header does not match the run's `workflowId`, `requestedBy`, a `user`/`model` trigger, a valid refresh token, and a future `exp` intake deadline is ignored and logged without its contents. A valid ticket replaces `extra.ticket`, clears `reauthRequired`, and resumes the same sandbox with a prompt notice that authorization was renewed.
   - Timeout uses `humanAnswerTimeoutHours` (default 12 hours). On timeout, the mark and stored ticket are cleared and the run continues without user authorization (subsequent `token-exchange` calls return the no-authorization tool error). Sending `stopRun` ends the run without pushing.
   - If a re-login wait and write/repository approvals are both pending after the same round, the re-login wait runs **first**, followed by the approval wait.
3. **Background refresh during waits**:
   - Whenever a run with an active ticket sits in a human wait, write/repository approval wait, or re-login wait, the wait loop wakes every `TOKEN_EXCHANGE_REFRESH_INTERVAL` (default 10 minutes) to refresh the ticket (`invalid_grant` or `invalid_token` on HTTP `400`/`401` marks the run for re-login; transient errors are logged without failing the run).
   - Known limitation: background refresh runs only between rounds while waiting, so your Keycloak SSO session idle timeout must be longer than a single agent execution round. When the run finishes, all cached upstream tokens, redaction secrets, and stored tickets are cleared.
4. **Backstage re-login button**:
   - The orchestrator still upserts `ReauthPending` and accepts Update `reauth` with a new ticket on `codeAgentWorkflow`. It exposes that state through the `pendingReauth` query.
   - **Limitation:** the sign-in-again button in Backstage AI Chat applies to async tasks that use `aiChat.tokenExchange` and `reauthPointer`. It has no effect on a delegated run of this agent. AI Chat does not send Update `reauth` for a delegated run. After the offline refresh token is rejected, continue with a new delegation.

## Settings

| Setting | Default | Reference |
|---|---|---|
| `TOKEN_EXCHANGE_ENABLED` | `false` | [Configuration reference](./configuration.md#environment-variables) |
| `TOKEN_EXCHANGE_KEY` | Required when enabled | [Configuration reference](./configuration.md#environment-variables) |
| `TOKEN_EXCHANGE_TOKEN_URL` | Derived from base URL and realm | [Configuration reference](./configuration.md#environment-variables) |
| `TOKEN_EXCHANGE_REVOKE_URL` | Derived when possible | [Configuration reference](./configuration.md#environment-variables) |
| `TOKEN_EXCHANGE_REVOKE_OPAQUE` | `false` | [Configuration reference](./configuration.md#environment-variables) |
| `TOKEN_EXCHANGE_BASE_URL` | Required with realm when the token URL is unset | [Configuration reference](./configuration.md#environment-variables) |
| `TOKEN_EXCHANGE_REALM` | Required with the base URL when the token URL is unset | [Configuration reference](./configuration.md#environment-variables) |
| `TOKEN_EXCHANGE_CLIENT_ID` | Required when enabled | [Configuration reference](./configuration.md#environment-variables) |
| `TOKEN_EXCHANGE_CLIENT_SECRET` | Required when enabled | [Configuration reference](./configuration.md#environment-variables) |
| `TOKEN_EXCHANGE_REFRESH_INTERVAL` | `600` | [Configuration reference](./configuration.md#environment-variables) |

Back to the [documentation index](./README.md).
