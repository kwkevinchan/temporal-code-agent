# `packages/core/src/adapters/http`

Serves all 13 orchestrator HTTP routes and the streaming LLM `/chat/completions` quota proxy via a declarative route table and shared auth, body-limit, and workspace-error middleware (`router.ts`, `llmProxyHandler.ts`, `sandboxRoutes.ts`, `orchestratorHttpServer.ts`); may depend only on `domain/*`, `usecases/*`, `adapters/{store-memory,llm-client,git-cli,repo-access,mcp,sandbox-dispatch}`, and `node:http`.
