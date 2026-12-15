# MCP gateway sample

This is a sample, not a default. The orchestrator does not ship an upstream. Nothing here is rendered by the Helm chart unless you copy it into `mcp.config` and set `mcp.enabled`.

The sandbox only receives a run key. It calls the orchestrator at `/mcp`. The orchestrator calls the upstream with whatever `auth` you configure (`static`, `none`, or a single `token-exchange`). A second exchange is not served.

> **Identity caveat.** Backstage's `externalAccess` (jwks) treats a token exchanged from Keycloak as an external service principal, not as a user. Backstage cannot filter these results per user (whether the upstream uses a static token or `token-exchange`): every run sees what that service principal may see. How to handle this is still open. The gateway itself is not affected.

A Backstage upstream that needs a Backstage user token sets `auth: { type: token-exchange, audience: ..., twoStageExchange: true }`. `twoStageExchange` is parsed and validated, and calls to that upstream return an error: the second exchange is not implemented. Token exchange is off by default (`TOKEN_EXCHANGE_ENABLED`). A single exchange (no `twoStageExchange`) is served when the switch is on. See the README.

`writeApproval` defaults to `"off"`. Write tools of that upstream are then hidden and are not forwarded. Set `"per-call"` to list them. Each call is recorded and waits for a person; one approval runs that call once. Quote the value in YAML (`"off"` or `"per-call"`). See the README.

## App config

Expose two built-in actions on a server named `code-agent`. The ids below are the tool names the upstream lists.

```yaml
backend:
  actions:
    pluginSources:
      - search
      - catalog
  mcpActions:
    servers:
      code-agent:
        filter:
          include:
            - id: search.query
            - id: catalog.get-catalog-entity
```

The streamable HTTP endpoint for that server is:

```text
http://backstage.example.com/api/mcp-actions/v1/code-agent
```

## Upstream document

`catalog` is the name the sandbox sees. Tool names keep a dot; the gateway adds the prefix, so the sandbox lists `catalog__search.query` and `catalog__catalog.get-catalog-entity`.

`MCP_TOKEN_CATALOG` is an env var on the orchestrator. In the chart, map it with `mcp.staticTokens` to an existing Secret. Do not put the token in this file.

```json
{
  "access": {
    "default": ["catalog"],
    "unverified": []
  },
  "upstreams": [
    {
      "name": "catalog",
      "url": "http://backstage.example.com/api/mcp-actions/v1/code-agent",
      "tools": ["search.query", "catalog.get-catalog-entity"],
      "auth": { "type": "static", "tokenEnv": "MCP_TOKEN_CATALOG" }
    }
  ]
}
```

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
        url: http://backstage.example.com/api/mcp-actions/v1/code-agent
        tools: [search.query, catalog.get-catalog-entity]
        auth:
          type: static
          tokenEnv: MCP_TOKEN_CATALOG
```

Runs with a verified grant (ai-chat dispatch) may call `catalog`. Runs without one get no upstreams; a `static` or `none` upstream can be added to `access.unverified` if those runs should use it. `access.byAction` can narrow or widen the list for the grant action.
