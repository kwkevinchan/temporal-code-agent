# `packages/core/src/usecases/ports`

Declares external port interfaces required by application use cases (`sandboxProvider.ts`, `agentRunner.ts`, `gitHost.ts`, `grantVerifier.ts`, `tokenExchange.ts`, `orchestratorActivities.ts`, `workflowRuntime.ts`), including `isSandboxUnavailableError` as part of the `SandboxProvider` port error contract; may depend only on `domain/*` and the types of `usecases/workspace`.
