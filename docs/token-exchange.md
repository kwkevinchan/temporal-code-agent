# Token exchange (off by default)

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
