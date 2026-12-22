# `packages/core/src/adapters/git-host`

Implements GitHub App, GitLab Token, and local SSH `GitHost` adapters for remote credentials and PR/MR lifecycle (`common.ts`, `github.ts`, `gitlab.ts`, `ssh.ts`, `index.ts`); may depend only on `domain/*`, `usecases/ports`, `adapters/env-config`, and `node:{crypto,fs}`.
