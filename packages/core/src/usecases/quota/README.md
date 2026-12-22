# `packages/core/src/usecases/quota`

Orchestrates per-user FIFO concurrency quota queueing, periodic liveness eviction, idle exit, and `continueAsNew` rollover (`runUserQuota.ts`); may depend only on `domain/*` and `usecases/ports`.
