# GitLab CI revise example

When a merge request has the `code-agent-fix` label and its source branch starts with `code-agent/`, a merge request pipeline job reads discussions and failed job logs, then starts `codeAgentWorkflow` in revise mode (`targetBranch` set, no new merge request).

## Setup

1. Include the job from the repository root so `.gitlab/code-agent/revise.mjs` resolves. The job uses the `test` stage; change the stage if the project does not have one.

   ```yaml
   include:
     - local: .gitlab/code-agent/.gitlab-ci.yml
   ```

2. Create a project access token with the `read_api` scope. Add these CI/CD variables:
   - `CODE_AGENT_GITLAB_TOKEN` (masked): the project access token.
   - `TEMPORAL_ADDRESS` (masked): Temporal frontend address.
   - `TEMPORAL_NAMESPACE` (optional): defaults to `default`.
   - `CODE_AGENT_APPROVERS` (optional): comma-separated `group:` or `user:` refs, 1 to 20. An invalid value fails the job.

3. Do not mark `CODE_AGENT_GITLAB_TOKEN` or `TEMPORAL_ADDRESS` as protected. Merge request pipelines for `code-agent/*` run on an unprotected branch, and protected variables are not injected there. `read_api` cannot push.

4. Adding the `code-agent-fix` label does not start a pipeline by itself. After adding the label, run a merge request pipeline for the merge request manually (for example **Run pipeline** on the merge request's Pipelines tab, or the API).

5. This is a pipeline job, not a webhook receiver. It runs only when all of these are true: the pipeline source is `merge_request_event`, the labels contain `code-agent-fix`, the source branch matches `code-agent/*`, and the target branch does not.

## What it sends

| Field | Value |
|---|---|
| `role` | `coder` |
| `workspaceKey` | `mr-<iid>` (stable for later revisions of the same merge request) |
| `repo` | `CI_PROJECT_PATH` |
| `baseBranch` | merge request target branch |
| `targetBranch` | merge request source branch |
| `spec` | instruction to revise the existing merge request, then `## Review comments` and `## CI failure` when those exist |

`repo` is sent as `CI_PROJECT_PATH`. Core and sandbox support multi-level GitLab subgroups (`group/.../name`; GitHub and SSH hosts stay limited to `owner/name`), but the `.gitlab/code-agent/revise.mjs` sample dispatch script currently checks for a single-slash `group/project` path and logs a skip without starting a run for nested groups (`group/subgroup/project`).

The script keeps the head and the tail of `spec` and limits it to 32000 characters before `temporal workflow start`. The workflow truncates again later, but the original input stays in history.

Discussions skip system notes and resolved notes. Failed job logs come from the newest failed pipeline of this merge request (from `GET /projects/:id/merge_requests/:iid/pipelines`, which includes merge request pipelines whose ref is `refs/merge-requests/<iid>/head` or `/merge`) other than the current pipeline, excluding a job named `code-agent-revise`, up to five jobs. If neither discussions nor logs are found, the run still starts and the spec says so.

There is no author-association filter. The label is the gate. Limit who can add `code-agent-fix` in the project settings.

The workflow id is `mr-<iid>-revise-<pipeline id>`, so a later pipeline can start while an earlier run is still waiting for a human. Two overlapping runs can race: the fast-forward push fails if the branch moved.

The files live under `.gitlab/code-agent/`, which is covered by the default blocked paths (`.gitlab/**`), so an agent patch cannot change this job or its script.

While the label stays on, every push to the source branch starts another merge request pipeline. When the head commit author is the agent (`code-agent <code-agent@users.noreply.github.com>`), the job skips, so the agent's own pushes do not dispatch another revise run.
