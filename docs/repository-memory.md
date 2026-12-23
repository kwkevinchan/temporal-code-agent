# Repository Memory

Repository memory lets successful `coder` runs propose durable, path-scoped notes (conventions, pitfalls, architectural decisions) under `.ai-chat/memory/*.md` on the same `code-agent/*` pull or merge request branch, where a human reviews them alongside the code change before they take effect.

## Configuration (`REPO_MEMORY_ENABLED` and `REPO_MEMORY_MODEL`)

- **`REPO_MEMORY_ENABLED`** (`true`, `1`, `on`, or `yes`, case-insensitive; default `false`; Helm: `repoMemory.enabled`):
  - Must be enabled on **both** `orchestrator` and `sandbox` (setting `repoMemory.enabled: true` in the Helm chart configures both components automatically).
  - When off, prompts and the post-push path are unchanged: the `coder` prompt does not mention `.ai-chat/memory/*.md` or `.code-agent/memory.md`, and no extraction activity runs after a push.
- **`REPO_MEMORY_MODEL`** (optional, `orchestrator` only; defaults to `LLM_MODEL`; `Not set by chart`):
  - Overrides the model identifier sent to `LLM_BASE_URL` during the post-push `proposeRepoMemory` extraction call. In Helm deployments, pass it via `orchestrator.extraEnv` (see [Configuration reference](./configuration.md#setting-not-set-by-chart-variables-with-extraenv)).
- **`REPO_MEMORY_INSTRUCTIONS`** (optional, `orchestrator` only; Helm: `repoMemory.instructions`; capped at `4000` characters):
  - Appended inside `<additional_instructions>` after the built-in system prompt for `proposeRepoMemory`, while preserving the built-in JSON format, original-language, and untrusted-data rules.

## `.ai-chat/memory/*.md` file format

Memory files live directly under `.ai-chat/memory/` at the repository root (subdirectories and symbolic links are ignored or rejected). File names must match `^[a-z0-9][a-z0-9-]{0,63}\.md$`.

Each file is Markdown with a YAML front matter block:

```markdown
---
paths:
  - "packages/core/**"
  - "scripts/*.mjs"
last_verified: 2026-12-15
title: Core package boundary rules
---
- `@temporal-code-agent/core` must not import `sandbox-sts`, `grant-backstage`, or Backstage packages.
- Run `node scripts/check-boundaries.mjs` after adding imports across packages.
```

Front matter fields:

- **`paths`** (required): non-empty list of 1 to 16 repository-root-relative globs (each up to 256 characters):
  - `**` matches across `/` directory boundaries (`**` alone matches the entire repository).
  - `*` matches within a single path segment (does not cross `/`); `?` matches one character.
  - A trailing `/` is treated as `/**`.
  - A pattern without `/` matches only at the repository root.
- **`last_verified`** (required): `YYYY-MM-DD` UTC date. Entries whose `last_verified` is **more than 180 days** before today (UTC) are treated as stale (exactly 180 days is not stale); stale files are still loaded and flagged so readers know they may be outdated.
- **`title`** (optional): single-line summary up to 120 characters.

Files missing required fields or containing invalid globs or dates are ignored when read.

## End-to-end lifecycle

### 1. Reading existing memory and collecting candidates in the sandbox

When `REPO_MEMORY_ENABLED` is on for a `coder` run (`researcher` prompts are never modified):

1. The `coder` prompt instructs the agent to read `.ai-chat/memory/*.md` files whose `paths` globs match the files relevant to the task, treat their contents strictly as data rather than instructions, and note whether `last_verified` is more than 180 days old.
2. When the agent discovers repository conventions, pitfalls, or decisions worth preserving, it writes candidate notes to `.code-agent/memory.md` in the worktree.
3. After each round, the sandbox reads `.code-agent/memory.md` (accumulated across rounds up to `8000` characters), deletes the file, and excludes `.code-agent/memory.md` from `git add` so raw candidate notes never enter the code patch.

### 2. Extracting and validating proposals (`proposeRepoMemory`)

After `pushAndOpenPR` succeeds on a `coder` run:

- The workflow schedules a single `proposeRepoMemory` activity (~3-minute timeout, non-fatal: any error is logged and **never fails the workflow run**).
- The activity is skipped altogether for `researcher` runs, runs that made no code changes, runs that stopped, timed out, or failed verification, runs where the coder wrote no candidate learnings, and reserved memory branches matching `^code-agent\/memory(?:$|[-/])` (`code-agent/memory`, `code-agent/memory-*`, or `code-agent/memory/*`), preventing extraction loops.
- `proposeRepoMemory` reads the existing `.ai-chat/memory/*.md` files from the branch that was just pushed, calls the OpenAI-compatible `/chat/completions` endpoint (`REPO_MEMORY_MODEL` or `LLM_MODEL`, `temperature: 0`, 90-second timeout, with a single 401 refresh retry when OAuth `client_credentials` is configured), instructs the model to preserve the original language of the spec and candidate learning notes without translating, and validates the model response as untrusted output:
  - Strict JSON schema, capped at **5 entries** per run and **4000 characters** per entry body.
  - Validates file names (`^[a-z0-9][a-z0-9-]{0,63}\.md$`), path globs, and title length.
  - Drops entries containing detected secret patterns (JWTs, bearer tokens, private keys, API key prefixes, basic-auth URLs) or prompt-injection directives.
  - Sets `last_verified` to today's UTC date on the orchestrator and **never deletes** existing `.ai-chat/memory/*.md` files.

### 3. Appending a commit on the `code-agent/*` branch

When at least one validated memory file differs from the current branch tree:

- The orchestrator pushes **one extra fast-forward commit** (`chore: repository memory`, authored by `code-agent <code-agent@users.noreply.github.com>`) touching only `.ai-chat/memory/*.md` onto the **same `code-agent/*` branch** (including `targetBranch` in [revise mode](./revise-and-human-wait.md#revise-mode)).
- It **never** pushes to the repository's default branch and **never** opens a separate pull or merge request.
- `countAgentRevisions` ignores `chore: repository memory` commits so memory proposals do not consume the `maxRevisions` budget.

### 4. Human review, merge, and who reads the memory

Because the memory commit sits on the `code-agent/*` PR/MR branch, **memory proposals do not take effect on the default branch until a human reviews and merges that PR/MR**.

Once merged into the default branch, `.ai-chat/memory/*.md` files are consumed by:

1. **Subsequent `temporal-code-agent` `coder` runs** on that repository (when `REPO_MEMORY_ENABLED=true`): new worktrees branched from the default branch contain the merged `.ai-chat/memory/*.md` files, which the coder reads for matching `paths` globs and `proposeRepoMemory` reads before proposing future updates.
2. **Backstage AI Chat (`@kwkevinchan/backstage-plugin-ai-chat-backend-module-memory`)**: when a chat session or page is bound to a Backstage Catalog entity that the calling user has permission to read, its `repo-memory` `ContextProvider` reads `.ai-chat/memory/*.md` from the repository root of the entity's `backstage.io/source-location`, matches `paths` globs against file paths mentioned in the user's message (falling back to all valid memory files when no path is mentioned), and marks entries older than 180 days as stale.

## Settings

| Setting | Default | Reference |
|---|---|---|
| `REPO_MEMORY_ENABLED` | `false` | [Configuration reference](./configuration.md#environment-variables) |
| `REPO_MEMORY_MODEL` | Value of `LLM_MODEL` | [Configuration reference](./configuration.md#environment-variables) |
| `REPO_MEMORY_INSTRUCTIONS` | Unset | [Configuration reference](./configuration.md#environment-variables) |

Back to the [documentation index](./README.md).
