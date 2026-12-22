# `packages/core/src/usecases/delegation`

Orchestrates multi-step delegation plans across quota queueing, budget and circuit-breaker guards, timer-paused step approval waits, agent and child-workflow step execution, dynamic step additions, and centralized five-step teardown (`runDelegation.ts`, `delegationRun.ts`, `delegationMessages.ts`, `chainWorkspace.ts`, `stepRunner.ts`, `stepSpec.ts`, `stepApprovalWait.ts`, `finalizeChain.ts`, `addStep.ts`); may depend only on `domain/*`, `usecases/ports`, and `usecases/workspace/leaseMath`.
