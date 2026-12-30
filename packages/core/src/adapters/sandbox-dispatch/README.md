# `packages/core/src/adapters/sandbox-dispatch`

Polls the `agent-sandbox-<shard>` activity queues on behalf of the sandboxes and reports their heartbeats and results to Temporal (`sandboxDispatcher.ts`); may depend only on `domain/*`, `adapters/env-config`, `node:crypto`, and `@temporalio/common`.
