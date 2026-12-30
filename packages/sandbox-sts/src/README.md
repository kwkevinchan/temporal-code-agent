# `packages/sandbox-sts/src`

Implements the StatefulSet sandbox worker (git mirror/bundle worktree lifecycle, read-only reference checkouts, `flock` serialization, 24-hour task-level GC, `version: 1` gzip workspace snapshots with OpenCode session export/import, `OpenCodeRunner` with STS bash soft guard, automated `verify`, 5 sandbox activities, the task loop that takes them from the orchestrator, and the public workflow bundle); depends only on `@temporal-code-agent/core` public subpaths and `@temporalio/*`.
