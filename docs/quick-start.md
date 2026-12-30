# Local quick start

Run `temporal-code-agent` on your machine with `deploy/docker-compose.yaml`, start a `researcher` task, and read the answer.

Documentation on `main` covers **v0.2.0+** (`role` on workflow input). If you run `v0.1.x` (which uses `subagentType`), follow the documentation at the [`v0.1.1`](https://github.com/kwkevinchan/temporal-code-agent/tree/v0.1.1/docs) tag. Back to the [documentation index](./README.md).

## Prerequisites

- Docker and Docker Compose
- An OpenAI-compatible LLM endpoint, set as `LLM_BASE_URL`, `LLM_API_KEY`, and `LLM_MODEL` (no vendor defaults; the orchestrator exits if any value is missing)
- A GitHub SSH private key. Compose leaves `GIT_HOST` unset, so the orchestrator uses SSH (`git@github.com:<owner>/<repo>.git`) even for a public GitHub repository. Pass that key as `GIT_SSH_KEY_FILE`.
  - The key must have no passphrase, because the orchestrator cannot ask for one.
  - The orchestrator container runs as user id `1000`. On Linux, that user must be able to read the key file. If your user id is different, use a separate copy of the key that belongs to user id `1000` with mode `600`.

## Required environment variables

`deploy/docker-compose.yaml` reads these values from your shell. The defaults reject every run or fail git.

| Variable | Compose default | Why you must set it |
|---|---|---|
| `LLM_BASE_URL` | empty | Orchestrator startup fails without a valid `http(s)` upstream. |
| `LLM_API_KEY` | empty | Required for static LLM auth (OAuth is a separate mode). |
| `LLM_MODEL` | empty | Required. There is no built-in model name. |
| `SANDBOX_AUTH_SECRET` | empty | Required, 32 characters or more. Signs the token that the sandbox uses to take its tasks. |
| `ALLOW_UNVERIFIED_RUNS` | `false` | Grant verification denies a missing grant unless this is the string `true`. |
| `GIT_ALLOWED_REPOS` | empty | An empty writable list rejects every repository (`repo not allowed`). Use `owner/name`, for example `kwkevinchan/temporal-code-agent`. |
| `GIT_SSH_KEY_FILE` | `/dev/null` | Mounted at `/run/secrets/git_ssh` on the orchestrator. Use your GitHub SSH private key, for example `$HOME/.ssh/id_ed25519`. |

`ALLOW_UNVERIFIED_RUNS` is checked with strict equality to `true` (not `1` / `yes`).

The Compose Temporal service already registers `ApprovalPending`, `ApprovalGroups`, and `ReauthPending`. You do not register search attributes for this local path.

## Start the stack

From a clean clone:

```sh
export LLM_BASE_URL=https://llm.example.com/v1
export LLM_API_KEY=sk-example
export LLM_MODEL=example/model
export ALLOW_UNVERIFIED_RUNS=true
export SANDBOX_AUTH_SECRET="$(openssl rand -hex 32)"
export GIT_ALLOWED_REPOS=kwkevinchan/temporal-code-agent
export GIT_SSH_KEY_FILE="$HOME/.ssh/id_ed25519"

docker compose -f deploy/docker-compose.yaml up --build
```

Wait until the orchestrator logs `LLM proxy on :8080` and the sandbox worker is polling. The Temporal UI listens at [http://127.0.0.1:8233](http://127.0.0.1:8233).

## Run a researcher task

The orchestrator worker registers workflow type `codeAgentWorkflow` on task queue `code-agent` (constant `ORCHESTRATOR_QUEUE`). Input is a JSON object. Required fields are `role`, `spec`, `repo`, and `baseBranch` (`role` must be `"researcher"` or `"coder"`). `workspaceKey` is optional.

Compose publishes only port `8233` (the UI) to the host; the gRPC frontend listens on `7233` inside the `temporal` container. Run the `temporal` CLI inside that container from a second terminal:

```sh
docker compose -f deploy/docker-compose.yaml exec temporal temporal workflow start \
  --address 127.0.0.1:7233 \
  --namespace default \
  --task-queue code-agent \
  --type codeAgentWorkflow \
  --workflow-id demo-researcher-1 \
  --input '{"role":"researcher","workspaceKey":"demo","repo":"kwkevinchan/temporal-code-agent","baseBranch":"main","spec":"In one paragraph, what does this repository do?"}'
```

`GIT_ALLOWED_REPOS` must include that `repo`. Change the example to another small public GitHub repository (for example `octocat/Hello-World` with `baseBranch` `master`) and set `GIT_ALLOWED_REPOS` to match.

You can also start the same input from the Temporal UI at [http://127.0.0.1:8233](http://127.0.0.1:8233): **Start Workflow**, type `codeAgentWorkflow`, task queue `code-agent`, namespace `default`.

## Inspect the result

Wait for completion and print the workflow result:

```sh
docker compose -f deploy/docker-compose.yaml exec temporal temporal workflow result \
  --address 127.0.0.1:7233 \
  --namespace default \
  --workflow-id demo-researcher-1
```

Example output:

```text
Results:
  Status          COMPLETED
  Result          {"artifacts":null,"sessionId":"ses_...","summary":"temporal-code-agent is a Temporal-based coding agent worker split into an orchestrator that holds LLM, git, and grant credentials and isolated sandbox workers that run OpenCode with short-lived per-run proxy keys.","usedTokens":160}
  ResultEncoding  json/plain
```

A successful `researcher` result is a JSON object with `summary` (the answer), `sessionId`, `artifacts`, and `usedTokens`. To inspect the full event history, run `temporal workflow show --workflow-id demo-researcher-1` or open the workflow in the Temporal UI.

A `coder` run on SSH does not open a GitHub pull request. It pushes `code-agent/<workspaceKey>-<taskId>` and returns a compare URL. GitHub App and GitLab hosts open a PR or MR.

## Next steps

- [How it works](./how-it-works.md)
- [Install on Kubernetes](./install-kubernetes.md)
- [Troubleshooting](./troubleshooting.md)
- [Configuration reference](./configuration.md)
- [Documentation index](./README.md)
