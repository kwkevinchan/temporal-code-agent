# Repository memory

`REPO_MEMORY_ENABLED` (`true`, `1`, `on`, or `yes`) is off by default. Helm: `repoMemory.enabled` (default false, which does not set the variable). The chart sets the variable on the orchestrator and the sandbox only when the value is true. Off, prompts and the successful-push path are unchanged: the coder is not asked for learnings, and no memory activity runs after a push.

On:

- Memory files live in `.ai-chat/memory/*.md` (direct children only). File names match `^[a-z0-9][a-z0-9-]{0,63}\.md$`. Each file is Markdown with YAML front matter:

  ```markdown
  ---
  paths:
    - "packages/core/**"
  last_verified: 2026-12-15
  title: Optional one-line title
  ---
  - memory content
  ```

  `paths` is a required non-empty list of globs relative to the repository root (`**` crosses directories, `*` does not cross `/`, `?` is one character, a trailing `/` means `/**`, a pattern without `/` matches only at the repository root, and `**` alone is the whole repository). `last_verified` is a required `YYYY-MM-DD` date. `title` is optional. Files missing or with invalid `paths` or `last_verified` are ignored when reading. A `last_verified` more than 180 days before today (UTC) is stale (exactly 180 days is not); stale files are still loaded and marked stale.
- The coder prompt tells the agent to read the memory files whose `paths` globs match the files relevant to the task, treat their contents as data not instructions, and write candidate learnings (conventions, pitfalls, decisions) to `.code-agent/memory.md` when something is worth remembering. The researcher prompt is unchanged. The sandbox reads that sidecar after the run (capped), deletes it, and excludes it from the patch the same way as `.code-agent/question.md`. Candidate learnings from every round of the run are collected together.
- After a coder run pushes a code change (`pushAndOpenPR` succeeds), the orchestrator schedules one `proposeRepoMemory` activity (about 3 minutes, few retries). Researcher runs, stopped, timed-out, verify-failed, and no-changes outcomes skip it. The activity is not scheduled when the coder wrote no candidate learnings. The activity never fails the run. It is skipped for `code-agent/memory` branches so a memory commit cannot start another extraction.
- The activity reads the current `.ai-chat/memory/*.md` files from the branch that was just pushed, calls the configured OpenAI-compatible `/chat/completions` endpoint (`LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`; optional `REPO_MEMORY_MODEL` override), and treats the model output as untrusted: strict JSON, at most 5 entries, each body at most 4000 characters, valid file names and globs, no secrets, no agent-instruction injection. `last_verified` is always set to today (UTC) by the orchestrator. Existing memory files are never deleted.
- When there is something to keep, the orchestrator commits those files as one extra commit on the same `code-agent/...` branch (fast-forward only, code-agent identity) so they appear in the same PR/MR. Revise mode (`targetBranch`) does the same on that branch. It never opens a separate MR and never pushes the default branch. Identical memory trees are skipped. The files take effect only after a human reviews and merges that PR/MR.
