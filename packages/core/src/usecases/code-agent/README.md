# `packages/core/src/usecases/code-agent`

Orchestrates single-task researcher and coder runs across workspace binding, sandbox failover, multi-round verification retries, six human/reauth/approval waits, and centralized teardown and PR/memory delivery (`runCodeAgent.ts`, `runState.ts`, `runKeys.ts`, `runText.ts`, `humanWaits.ts`, `waitLoop.ts`, `workspaceSession.ts`, `teardownAndDeliver.ts`); may depend only on `domain/*`, `usecases/ports`, and `usecases/workspace/leaseMath`.
