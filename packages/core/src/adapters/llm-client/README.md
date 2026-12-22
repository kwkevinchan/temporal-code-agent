# `packages/core/src/adapters/llm-client`

Provides upstream LLM authentication (static API key and OAuth `client_credentials` refresh) and `/chat/completions` forwarding with single `401` refresh retry (`llmAuth.ts`); may depend only on `domain/*`, `adapters/env-config`, and `adapters/token-exchange/ticket`.
