# MCP gateway sample

This is a sample, not a default. The orchestrator does not ship an upstream. Nothing here is rendered by the Helm chart unless you copy it into `mcp.config` and set `mcp.enabled`.

The sandbox only receives a run key. It calls the orchestrator at `/mcp`. The orchestrator calls the upstream with whatever `auth` you configure (`static` or `none`). `token-exchange` is not accepted yet.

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
    "verified": ["catalog"],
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
      verified: [catalog]
      unverified: []
    upstreams:
      - name: catalog
        url: http://backstage.example.com/api/mcp-actions/v1/code-agent
        tools: [search.query, catalog.get-catalog-entity]
        auth:
          type: static
          tokenEnv: MCP_TOKEN_CATALOG
```

Verified runs may call `catalog`. Unverified runs get no upstreams. `access.byAction` can be added later; it is parsed and not applied, because the grant has no action claim.
