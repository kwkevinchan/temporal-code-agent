# `packages/core/src/adapters/temporal-workflow`

Serves as the sole workflow-bundle adapter touching `@temporalio/workflow`, defining message tokens and binding Temporal workflow primitives into `usecases/{code-agent,delegation,quota}` (`messages.ts`, `temporalRuntime.ts`, `codeAgentEntry.ts`, `delegationEntry.ts`, `delegationTypesEntry.ts`, `userQuotaEntry.ts`, `workflowBindings.ts`); may depend only on `domain/*`, `usecases/*`, and `@temporalio/workflow` (never on Node `adapters/*` or `node:*`).
