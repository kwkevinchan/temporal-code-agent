# `packages/core/src/adapters/temporal-activities`

Wraps orchestrator domain services and use cases into the 36 public Temporal activities and maps domain errors to `ApplicationFailure` codes (`grantAndKey.ts`, `workspace.ts`, `gitAndMemory.ts`, `humanAndApproval.ts`, `delegation.ts`, `index.ts`); may depend on `domain/*`, `usecases/*`, other Node `adapters/*`, `node:crypto`, and `@temporalio/activity`.
