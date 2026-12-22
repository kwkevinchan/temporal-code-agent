# `packages/core/src/usecases/workspace`

Coordinates workspace store state, snapshot blob cleanup, injected repository access checks, and pure wait-period lease renewal math (`workspaceService.ts`, `leaseMath.ts`); may depend only on `domain/*` and `usecases/ports`.
