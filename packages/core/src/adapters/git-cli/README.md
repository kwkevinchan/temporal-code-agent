# `packages/core/src/adapters/git-cli`

Wraps local `git` subprocesses for bare mirrors, bundle creation, 3-way patch application, blocked-path enforcement, and agent revision counting (`gitCli.ts`); may depend only on `domain/*`, `usecases/ports`, `adapters/git-host`, `adapters/env-config`, and `@temporalio/activity`.
