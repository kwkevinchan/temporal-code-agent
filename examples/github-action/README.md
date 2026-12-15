# GitHub Actions Dispatch Example

A minimal workflow that starts `codeAgentWorkflow` on a Temporal cluster when a GitHub issue receives the `code-agent` label.

## Setup

1. Copy [`code-agent-dispatch.yml`](./code-agent-dispatch.yml) into `.github/workflows/` in your target repository.
2. Add the repository secret `TEMPORAL_ADDRESS` (and optional variable `TEMPORAL_NAMESPACE`, defaulting to `default`).
3. Ensure your orchestrator deployment allows the target repository in `GIT_ALLOWED_REPOS` (the writable list; `GIT_WRITABLE_REPOS` is unioned with it, and `GIT_READABLE_REPOS` adds read-only repositories) and has appropriate grant verification configured (for example, a custom `GrantVerifier` or `ALLOW_UNVERIFIED_RUNS=true` for private internal networks). Cross-repo read access stays off unless `REPO_ACCESS_ENABLED` is set.
4. Apply the `code-agent` label to an issue to trigger a run.

## Revise an existing pull request

[`code-agent-revise.yml`](./code-agent-revise.yml) starts a coder run with `targetBranch` set to the pull request head, so the agent fast-forward pushes the existing `code-agent/*` branch instead of opening a new pull request. `baseBranch` is the pull request's base branch.

Copy both [`code-agent-revise.yml`](./code-agent-revise.yml) and [`revise-payload.mjs`](./revise-payload.mjs) to `.github/workflows/` on the default branch. `workflow_run` only fires for the workflow file on the default branch. `pull_request` and `pull_request_review` check out the merge ref, which includes the script from the base branch.

The workflow uses `TEMPORAL_ADDRESS` and optional `TEMPORAL_NAMESPACE` the same way as the issue workflow. Optional variable `CODE_AGENT_APPROVERS` is a comma-separated list of `group:` or `user:` refs (1 to 20). An invalid list fails the job. Permissions are `contents: read`, `pull-requests: read`, and `actions: read`. The job does not comment on the pull request.

Replace `workflows: ["CI"]` with the names or filenames of the CI workflows to watch. The list has no wildcard. Do not list `code-agent-revise`.

A run starts only for a pull request from this repository (not a fork) whose head branch starts with `code-agent/` and whose base branch does not. Three events qualify:

- `pull_request_review` submitted with `changes_requested`, and `author_association` of `OWNER`, `MEMBER`, or `COLLABORATOR`. The spec includes that review's body and its inline comments under `## Review comments`.
- `workflow_run` completed with conclusion `failure`. The pull request comes from `workflow_run.pull_requests` (often empty for forks; the job skips then). Logs of that failed run go under `## CI failure`. A failure of this workflow (`name` `code-agent-revise` or path `.github/workflows/code-agent-revise.yml`) is ignored.
- `pull_request` labeled `code-agent-fix`. The spec includes trusted review bodies (`CHANGES_REQUESTED` and `COMMENTED`) and trusted inline comments, plus the latest failed run on the head branch other than one named `code-agent-revise`. The label event has no `author_association`. The actor must be the repository owner or have repository permission `admin`, `maintain`, `write`, or `triage` (`GET /repos/{repo}/collaborators/{actor}/permission`; 404 skips, any other error fails the job). An organization member with no permission on the repository is not treated as a member, because the token often cannot read organization membership.

Each spec starts with a line telling the agent to address the feedback on the existing pull request. The script keeps the head and the tail and limits the spec to 32000 characters before `temporal workflow start`.

`workspaceKey` is `pr-<number>`. The workflow id is `pr-<number>-revise-<github run id>`, so a new event can start while an earlier revise is still waiting for a human. There is no concurrency group that cancels in-progress jobs. Two overlapping runs can race: the fast-forward push fails if the branch moved.
