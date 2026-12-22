# `packages/core/src/adapters/mcp`

Implements the stateless MCP Streamable HTTP JSON-RPC gateway, SHA-256 write-approval recording, and upstream MCP HTTP/SSE client; `runContext.ts` gives the gateway its only view of a run, through `RunContextSource` (`gateway.ts`, `limits.ts`, `runContext.ts`, `writeApprovalStore.ts`, `upstreamClient.ts`, `upstreamAuth.ts`, `config.ts`); may depend only on `domain/*`, `usecases/*`, `adapters/{env-config,grant,token-exchange,repo-access}`, and `node:{crypto,fs,http}`.
