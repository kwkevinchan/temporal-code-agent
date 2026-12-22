# `packages/core/src/adapters/repo-memory`

Reads in-repository `.ai-chat/memory/*.md` entries and distils, filters, and commits new repository memories via the LLM client after coder pushes (`repoMemory.ts`); may depend only on `domain/*`, `usecases/ports`, and `adapters/{env-config,llm-client,git-cli,git-host}`.
