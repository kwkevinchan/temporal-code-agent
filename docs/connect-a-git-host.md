# Connect a Git host

The orchestrator clones repositories, pushes `code-agent/*` branches, and opens a pull or merge request. Sandboxes receive a bundle or a workspace snapshot. They do not hold the GitHub App key, the GitLab token, or the SSH private key.

Set `GIT_HOST` to `github` or `gitlab`, or leave it empty for SSH. The chart value `git.host` defaults to `ssh`, which omits `GIT_HOST`. An empty `GIT_HOST` selects SSH.

The repository must also be on the orchestrator's allowlists. `GIT_ALLOWED_REPOS` is the writable alias. `GIT_WRITABLE_REPOS` is unioned into that writable list. `GIT_READABLE_REPOS` adds repositories that can be read and bundled without a push. See [Read-only repository access](./repository-access.md) for wildcard rules.

![How the orchestrator reaches a Git host](./images/connect-a-git-host.excalidraw.svg)

## GitHub App

Set `GIT_HOST=github` (`git.host: github`).

The App must be installed on the repository. The orchestrator signs an App JWT (RS256) with `GITHUB_APP_ID` and the PEM at `GITHUB_APP_PRIVATE_KEY_FILE`, then:

1. `GET /repos/{owner}/{repo}/installation` to find the installation id.
2. `POST /app/installations/{id}/access_tokens` to mint an installation token scoped to that repository.
3. Pushes over HTTPS as the user `x-access-token`.
4. Lists and opens pull requests with `GET` and `POST /repos/{owner}/{repo}/pulls`.

Those calls need these GitHub App permissions:

| Permission | Access |
|---|---|
| Metadata | Read |
| Contents | Read and write |
| Pull requests | Read and write |

`GITHUB_API_URL` defaults to `https://api.github.com`. `GITHUB_WEB_URL` defaults to `https://github.com` (or to `GITHUB_API_URL` with a trailing `/api/v3` removed). For GitHub Enterprise, set `git.github.apiUrl` and `git.github.webUrl`. Empty chart values omit the variables and keep the public defaults. Repository paths are `owner/name`.

The chart mounts `git.github.existingSecret` at the key `git.github.key` (default `private-key.pem`) and sets `GITHUB_APP_PRIVATE_KEY_FILE` to that file. That path is set by the chart.

## GitLab

Set `GIT_HOST=gitlab` (`git.host: gitlab`).

Provide a project or group access token in `GITLAB_TOKEN_FILE` with scopes `write_repository` and `api`. The chart mounts `git.gitlab.existingSecret` at the key `git.gitlab.key` (default `token`) and sets `GITLAB_TOKEN_FILE`. That path is set by the chart.

`GITLAB_BASE_URL` defaults to `https://gitlab.com`. Set `git.gitlab.baseUrl` for a self-managed instance. Empty means the public default. Repository paths can include subgroups (`group/subgroup/project`).

The same token is used for HTTPS git and for the merge request API.

## SSH

Leave `GIT_HOST` unset. The chart default `git.host: ssh` does that.

Pushes use `git@github.com:{owner}/{repo}.git`. The host name is fixed. SSH does not open a pull request. The result is a compare URL. Repository paths are `owner/name`.

The chart copies `git.ssh.existingSecret` (key `git.ssh.key`, default `id`) to `/tmp/id` and sets `GIT_SSH_KEY_FILE=/tmp/id`. Outside the chart, point `GIT_SSH_KEY_FILE` at the private key, or rely on the ambient `ssh` configuration when it is unset.

## Blocked paths

Before a commit is pushed, these paths are rejected. `GIT_BLOCKED_PATHS` (`git.blockedPaths`) adds globs on top of the built-in list. An empty chart value omits the variable, and the built-in globs still apply.

| Host | Built-in blocked paths |
|---|---|
| GitHub | `.github/workflows/**` |
| GitLab | `.gitlab-ci.yml`, `.gitlab/**` |
| SSH | GitHub and GitLab lists, both |

## Pull request title and description

A `coder` run that opens a new pull or merge request sets its title and description.

The title is the first of these:

1. The `prTitle` workflow input.
2. The title the coder writes from its changes, at most 72 characters. `PR_TITLE_PROMPT` and `PR_TITLE_FORMAT` on `sandbox` guide it.
3. The first line of `spec`, at most 72 characters.

The description template is the first of these:

1. The `prTemplate` workflow input, at most 16000 characters.
2. The file that the `prTemplatePath` workflow input names, relative to the root of the repository. A path that leaves the repository fails the run with `BadInput`. A missing file is skipped.
3. A template of the repository, in this order: `.gitlab/merge_request_templates/Default.md` (any letter case), `.github/pull_request_template.md`, `.github/PULL_REQUEST_TEMPLATE.md`, `docs/pull_request_template.md`, `PULL_REQUEST_TEMPLATE.md`.
4. `PR_DESCRIPTION_TEMPLATE_FILE`, then `PR_DESCRIPTION_TEMPLATE`, on `sandbox`. In the chart, set them with `sandbox.extraEnv`.
5. A built-in summary.

The coder fills in the template from its changes. The template is passed to it as untrusted data. After verification, these placeholders are replaced. Other `{{...}}` text stays as it is.

| Placeholder | Value |
|---|---|
| `{{summary}}` | The final answer of the agent. |
| `{{diffStat}}` | `git diff --stat` of the committed change. |
| `{{verification}}` | The verify commands and their results. |
| `{{workflowId}}` | The workflow id. |
| `{{workflowUrl}}` | `WORKFLOW_UI_BASE_URL` on `orchestrator` followed by `/<workflowId>`, or the workflow id. |

Secrets are redacted from the title and the description. A revision (`targetBranch`) keeps the existing description and uses the new title for its commit only.

## Settings

| Setting | Default | Reference |
|---|---|---|
| `GIT_HOST` | Empty (SSH) | [Configuration reference](./configuration.md#environment-variables) |
| `GIT_ALLOWED_REPOS` | Empty list | [Configuration reference](./configuration.md#environment-variables) |
| `GIT_WRITABLE_REPOS` | Empty list | [Configuration reference](./configuration.md#environment-variables) |
| `GIT_READABLE_REPOS` | Empty list | [Configuration reference](./configuration.md#environment-variables) |
| `GIT_BLOCKED_PATHS` | Empty (built-in CI globs still apply) | [Configuration reference](./configuration.md#environment-variables) |
| `WORKFLOW_UI_BASE_URL` | Unset | [Configuration reference](./configuration.md#environment-variables) |
| `PR_TITLE_PROMPT` | Unset | [Configuration reference](./configuration.md#environment-variables) |
| `PR_TITLE_FORMAT` | Unset | [Configuration reference](./configuration.md#environment-variables) |
| `PR_DESCRIPTION_TEMPLATE_FILE` | Unset | [Configuration reference](./configuration.md#environment-variables) |
| `PR_DESCRIPTION_TEMPLATE` | Unset | [Configuration reference](./configuration.md#environment-variables) |
| `GIT_SSH_KEY_FILE` | Unset outside the chart | [Configuration reference](./configuration.md#environment-variables) |
| `GITHUB_APP_ID` | Required when `GIT_HOST=github` | [Configuration reference](./configuration.md#environment-variables) |
| `GITHUB_APP_PRIVATE_KEY_FILE` | Required when `GIT_HOST=github` | [Configuration reference](./configuration.md#environment-variables) |
| `GITHUB_API_URL` | `https://api.github.com` | [Configuration reference](./configuration.md#environment-variables) |
| `GITHUB_WEB_URL` | `https://github.com` | [Configuration reference](./configuration.md#environment-variables) |
| `GITLAB_TOKEN_FILE` | Required when `GIT_HOST=gitlab` | [Configuration reference](./configuration.md#environment-variables) |
| `GITLAB_BASE_URL` | `https://gitlab.com` | [Configuration reference](./configuration.md#environment-variables) |

Chart defaults: `git.host` is `ssh`, `git.ssh.key` is `id`, `git.github.key` is `private-key.pem`, and `git.gitlab.key` is `token`.

Back to the [documentation index](./README.md).
