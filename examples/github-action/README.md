# GitHub Actions Dispatch Example

A minimal workflow that starts `codeAgentWorkflow` on a Temporal cluster when a GitHub issue receives the `code-agent` label.

## Setup

1. Copy [`code-agent-dispatch.yml`](./code-agent-dispatch.yml) into `.github/workflows/` in your target repository.
2. Add the repository secret `TEMPORAL_ADDRESS` (and optional variable `TEMPORAL_NAMESPACE`, defaulting to `default`).
3. Ensure your orchestrator deployment allows the target repository in `GIT_ALLOWED_REPOS` and has appropriate grant verification configured (for example, a custom `GrantVerifier` or `ALLOW_UNVERIFIED_RUNS=true` for private internal networks).
4. Apply the `code-agent` label to an issue to trigger a run.
