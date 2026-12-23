# MCP gateway sample

This is a sample, not a default. The orchestrator does not ship an upstream. Nothing here is rendered by the Helm chart unless you copy it into `mcp.config` and set `mcp.enabled`.

The sandbox only receives a run key. It calls the orchestrator at `/mcp`. The orchestrator calls the upstream with whatever `auth` you configure (`static`, `none`, `token-exchange`, or `token-exchange` with `twoStageExchange: true`).

`writeApproval` defaults to `"off"`. Write tools of that upstream are then hidden and are not forwarded. Set `"per-call"` to list them. Each call is recorded and waits for a person; one approval runs that call once. Quote the value in YAML (`"off"` or `"per-call"`). See [Write tools](../../docs/mcp-gateway.md#untrusted-results-and-write-tools).

## Backstage Knowledge Upstream (`token-exchange` + `twoStageExchange: true`)

Knowledge tools (`knowledge.search`, `knowledge.get_doc_outline`, `knowledge.read_section`) enforce per-user Backstage Catalog entity read permissions. Because Backstage's `externalAccess` treats external JWTs as a service principal, calling Backstage as the initiating user requires **two-stage token exchange**:

1. Install `@kwkevinchan/backstage-plugin-ai-chat-backend-module-knowledge` and `@kwkevinchan/backstage-plugin-auth-backend-module-keycloak-bearer-provider` in Backstage.
2. Configure `auth.providers.keycloak-bearer` in Backstage with `audience` set **strictly** to the dedicated orchestrator client id and `authorizedParties` (required) listing only that client. Point the orchestrator at Backstage's in-cluster Kubernetes Service address (in the upstream `url` or `backstageAuthUrl`), and block `/api/auth/keycloak-bearer/refresh` on your external Ingress or API Gateway. Because `backstageAuthUrl` defaults to `<upstream origin>/api/auth/keycloak-bearer/refresh`, using Backstage's public external URL for `url` without overriding `backstageAuthUrl` would route the orchestrator through external Ingress and block it too. Kubernetes `NetworkPolicy` only restricts which pods/IPs can reach Backstage's port—it cannot filter HTTP paths.
3. In Keycloak, add an audience mapper on the orchestrator client that adds the client itself to the access token. Without it, the exchange fails with `Requested audience not available`. See [Token exchange](../../docs/token-exchange.md#token-exchange-off-by-default).
4. Enable `TOKEN_EXCHANGE_ENABLED=true` (Helm: `tokenExchange.enabled: true`) on the orchestrator (requires `@temporal-code-agent/auth-keycloak` installed, which is included in the container image) and delegated offline authorization on `ai-chat` (`aiChat.delegation.offlineAuth.enabled: true`). Delegation stays inactive unless `aiChat.delegation.enabled` is also true.
5. **Do not use `static` auth for the knowledge upstream.** Always use `token-exchange` with `twoStageExchange: true`. Automatic runs without a user ticket receive a clear error without aborting the run.

### Backstage app-config

```yaml
auth:
  providers:
    keycloak-bearer:
      issuer: https://keycloak.example.com/realms/my-realm
      audience: orchestrator
      # Required. Only tokens issued to the exchange client (azp) are accepted.
      authorizedParties:
        - orchestrator
      signIn:
        resolvers:
          - resolver: emailMatchingUserEntityProfileEmail

backend:
  actions:
    pluginSources:
      - ai-chat
      - catalog
  mcpActions:
    servers:
      code-agent-knowledge:
        filter:
          include:
            - id: knowledge.search
            - id: knowledge.get_doc_outline
            - id: knowledge.read_section
```

### Orchestrator MCP config (two-stage `token-exchange`)

When `twoStageExchange: true` is set, the orchestrator sends the run's Keycloak user access token directly to `GET <origin>/api/auth/keycloak-bearer/refresh` (or an explicit `backstageAuthUrl`) to obtain a Backstage user identity token. The Backstage token is cached in memory per run until shortly before expiry, dropped when the run ends, and never logged.

```json
{
  "access": {
    "default": ["knowledge"],
    "unverified": []
  },
  "upstreams": [
    {
      "name": "knowledge",
      "url": "http://backstage.backstage.svc:7007/api/mcp-actions/v1/code-agent-knowledge",
      "tools": [
        "knowledge.search",
        "knowledge.get_doc_outline",
        "knowledge.read_section"
      ],
      "auth": {
        "type": "token-exchange",
        "audience": "orchestrator",
        "twoStageExchange": true
      }
    }
  ]
}
```

```yaml
tokenExchange:
  enabled: true

mcp:
  enabled: true
  publicUrl: http://code-agent-orchestrator:8080/mcp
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
          # Optional override; defaults to <upstream origin>/api/auth/keycloak-bearer/refresh
          # backstageAuthUrl: http://backstage.backstage.svc:7007/api/auth/keycloak-bearer/refresh
```

## Non-user Catalog sample (`static` auth)

For a read-only non-user upstream where per-user filtering is not needed (not for `knowledge.*`), `static` auth can be used:

```yaml
mcp:
  enabled: true
  publicUrl: http://code-agent-orchestrator:8080/mcp
  staticTokens:
    MCP_TOKEN_CATALOG:
      secretName: mcp-catalog
      key: token
  config:
    access:
      default: [catalog]
      unverified: []
    upstreams:
      - name: catalog
        url: http://backstage.backstage.svc:7007/api/mcp-actions/v1/code-agent
        tools: [search.query, catalog.get-catalog-entity]
        auth:
          type: static
          tokenEnv: MCP_TOKEN_CATALOG
```
