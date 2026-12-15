# GitLab CI revise example

When a merge request has the `code-agent-fix` label and its source branch starts with `code-agent/`, a merge request pipeline job reads discussions and failed job logs, then starts `codeAgentWorkflow` in revise mode (`targetBranch` set, no new merge request).

## Setup

1. Include the job from the repository root so `examples/gitlab-ci/revise.mjs` resolves. The job uses the `test` stage; change the stage if the project does not have one.

   ```yaml
   include:
     - local: examples/gitlab-ci/.gitlab-ci.yml
   ```

2. Create a project access token with the `read_api` scope. Add these CI/CD variables:
   - `CODE_AGENT_GITLAB_TOKEN` (masked): the project access token.
   - `TEMPORAL_ADDRESS` (masked): Temporal frontend address.
   - `TEMPORAL_NAMESPACE` (optional): defaults to `default`.
   - `CODE_AGENT_APPROVERS` (optional): comma-separated `group:` or `user:` refs, 1 to 20. An invalid value fails the job.

3. Do not mark `CODE_AGENT_GITLAB_TOKEN` or `TEMPORAL_ADDRESS` as protected. Merge request pipelines for `code-agent/*` run on an unprotected branch, and protected variables are not injected there. `read_api` cannot push.

4. This is a pipeline job, not a webhook receiver. It runs only when all of these are true: the pipeline source is `merge_request_event`, the labels contain `code-agent-fix`, the source branch matches `code-agent/*`, and the target branch does not.

## What it sends

| Field | Value |
|---|---|
| `subagentType` | `coder` |
| `workspaceKey` | `mr-<iid>` (stable for later revisions of the same merge request) |
| `repo` | `CI_PROJECT_PATH` |
| `baseBranch` | merge request target branch |
| `targetBranch` | merge request source branch |
| `spec` | instruction to revise the existing merge request, then `## Review comments` and `## CI failure` when those exist |

`repo` is sent as `CI_PROJECT_PATH`. Only a project path with one slash (`group/project`) is supported, because the sandbox workspace check accepts only the `owner/name` shape. For a project in a nested group (`group/subgroup/project`), the job logs a skip and does not start a run.

The script keeps the head and the tail of `spec` and limits it to 32000 characters before `temporal workflow start`. The workflow truncates again later, but the original input stays in history.

Discussions skip system notes. Failed job logs come from the newest failed pipeline on the source branch other than the current pipeline, excluding a job named `code-agent-revise`, up to five jobs. If neither discussions nor logs are found, the run still starts and the spec says so.

There is no author-association filter. The label is the gate. Limit who can add `code-agent-fix` in the project settings.

The workflow id is `mr-<iid>-revise-<pipeline id>`, so a later pipeline can start while an earlier run is still waiting for a human. Two overlapping runs can race: the fast-forward push fails if the branch moved.
