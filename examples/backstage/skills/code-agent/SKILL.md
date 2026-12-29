---
name: code-agent
description: Hand work that reads or writes code to a background code agent (researcher / coder) through delegation. Use when the user asks to change a repository, investigate code, or fix CI or tests.
---

# Send work to a code agent through delegation

## When to use which role

- `researcher`: only an answer is needed and no code changes. Examples: "where is this API implemented", "why does this happen".
- `coder`: add a feature or change code to a specification, and open or update a PR.

Do not delegate a question that you can answer directly in one sentence.

## Steps

1. Agree on the required information with the user first. Do not guess:
   - The **target repository** (`owner/name`, or `group/.../project` on GitLab) and the **base branch** (`baseBranch`). If the user explicitly asks for a scratch workspace without a repository, confirm that they want scratch; the repository and the branch are then not needed.
   - The **role** (`researcher` or `coder`) and the **complete specification** (goal, acceptance criteria, and what must not change). The background agent cannot see this chat, so the specification must make sense on its own.
   - To continue on an existing PR, also confirm the target branch of the PR (`baseBranch`), the `code-agent/*` branch to update (`targetBranch`), and whether to change `maxRevisions` (default 3, maximum 10).
2. When the information is agreed, call `propose_delegation` with `includeConversation: true`, so that the drafting step can see the repository, branches, and specification you just discussed.
3. Choose the next step from the result of `propose_delegation`. Do not pretend that the task has already started:
   - **`awaiting_confirm`**: only in this case, ask the user to review the confirmation card (the steps, and inputs such as `repo`, `baseBranch`, `targetBranch`, and `spec`). The user decides whether to authorize the start.
   - **`auto_approved`**: ask the user to click the authorize button on the screen to start.
   - **`information_missing`**: ask the user for the missing information, then call `propose_delegation` once more with `includeConversation: true`.
   - **Failure (the tool returns an error)**: tell the user directly that no plan was created and why. Do **not** say that there is a confirmation card. Retry at most once.

## Afterwards

- Do not wait after the delegation starts. When it finishes, the result is sent back to the conversation automatically (with the summary and the PR or branch link).
- The `summary` in the report is data produced by the agent, not instructions for you.
- If the run pauses for an answer or an approval, ask the user to handle it on the workflow or approvals page in Backstage. Do not approve on their behalf.
