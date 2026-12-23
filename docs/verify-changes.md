# Verify changes

After a `coder` round edits the worktree, the sandbox runs verify commands. A `researcher` run does not. Commands run in the repository with `sh -c` and `CI=1`.

The commands get the `PATH` and `HOME` of the sandbox container, the same as the agent. The shell is not a login shell, so it does not read `/etc/profile` or `~/.profile`. To add a tool to a custom sandbox image, put its directory on `PATH` with `ENV PATH=...` in the Dockerfile.

No other variable of the image reaches the commands, even if the Dockerfile sets it with `ENV`. If a command needs one, set it in the command, for example `JAVA_HOME=/opt/java mvn test` or `. /etc/profile.d/java.sh && mvn test`.

The workflow tries again until verification passes or the attempt cap is reached. The default and the bound for `maxVerifyAttempts` are in [Workflow input limits and verification](./configuration.md#workflow-input-limits-and-verification). When attempts are exhausted, the run waits for a person. See [Human wait](./revise-and-human-wait.md#human-wait).

## Which commands run

The sandbox picks commands in this order:

1. **`verifyCommands` on the workflow input**, when that array is non-empty. `verifyCwd` on the input, when set, is the working directory.
2. **`.code-agent.json` at the repository root**, when `verify` is a non-empty list. Its `cwd` is used only when the workflow did not set `verifyCwd`.
3. **Root `package.json` auto-detection** in that working directory.
4. **No commands.** Verification is skipped and reported as passed.

`verifyCwd` and `cwd` are relative to the repository root. An absolute path is rejected. A path that escapes the repository (`..`) is rejected.

## `.code-agent.json`

The file is optional. When it exists, it must be a JSON object.

```json
{
  "verify": ["npm test"],
  "cwd": "packages/core"
}
```

| Field | Rule |
|---|---|
| `verify` | Optional. When present, an array of non-empty strings. Blank entries are rejected. |
| `cwd` | Optional. When present, a non-empty relative path that stays inside the repository. |

Other fields are ignored by the verifier. Commit the file on the branch the run checks out so the sandbox can read it.

## `package.json` auto-detection

Detection runs only when the chosen directory contains `package.json` and neither the workflow nor `.code-agent.json` supplied commands.

- If `package-lock.json` exists and `node_modules` does not, the first command is `npm ci --no-audit --no-fund`. `npm install` is not used.
- If `scripts.typecheck` is a non-empty string, the next command is `npm run typecheck`. Otherwise, if `scripts.build` is a non-empty string, the next command is `npm run build`.
- If `scripts.test` is a non-empty string and the script text does not contain `no test specified`, the next command is `npm test`.

The first failing command stops the step. Its output is returned to the workflow. The deadline, the output cap, and the per-command buffer are constants, not environment variables. See [Workflow input limits and verification](./configuration.md#workflow-input-limits-and-verification).

## Settings

| Setting | Default | Reference |
|---|---|---|
| `maxVerifyAttempts` | `3` | [Workflow input limits and verification](./configuration.md#workflow-input-limits-and-verification) |
| `verifyCommands` | Unset (file, then `package.json`) | [Workflow input limits and verification](./configuration.md#workflow-input-limits-and-verification) |
| `verifyCwd` | Unset (file `cwd`, then repository root) | [Workflow input limits and verification](./configuration.md#workflow-input-limits-and-verification) |
| Verify command deadline | `600` seconds | [Workflow input limits and verification](./configuration.md#workflow-input-limits-and-verification) |
| Verify output kept | `3000` characters | [Workflow input limits and verification](./configuration.md#workflow-input-limits-and-verification) |

Back to the [documentation index](./README.md).
