# `packages/core/src/domain/security`

Provides pure secret redaction, `<untrusted-content>` anti-injection wrapping, blocked-path and repository allowlist wildcard matching, write/repo-access approval record state transitions, and natural-language approval reply parsing without `node:crypto` (`redact.ts`, `untrustedWrap.ts`, `blockedPaths.ts`, `repoAllowlist.ts`, `approvalRecords.ts`, `approvalDecision.ts`); may depend only on `domain/shared`.
