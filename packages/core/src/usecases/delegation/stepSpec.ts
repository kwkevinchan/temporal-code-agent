import type { AppendedUserMessage, DelegationAgentStep, DelegationBrief } from '../../domain/delegation/types';
import { MAX_SPEC_CHARS } from '../../domain/shared/constants';
import { truncateHeadTail } from '../../domain/shared/truncate';

// Both role prompts talk about the repository in the current directory. Without this, the agent
// spends several model calls on looking for one.
const NO_REPOSITORY =
  'No repository is checked out for this task. Do not look for one in the current directory. ' +
  'Work with the text of the task and with your tools.';

// Without this, an agent that is asked for a pull request looks for Git credentials until the token budget is used up.
const NO_GIT_REMOTE =
  'This sandbox has no Git remote credentials. Never run `git commit`, `git push`, `gh`, `glab` or `curl`, ' +
  'and do not look for a GitHub or GitLab token or API.';
const PUBLISHED_BY_ORCHESTRATOR =
  'Edit the files and check them. When the checks pass, the orchestrator commits, pushes and opens the pull or merge request.';
const NOT_PUBLISHED = 'This step only edits and checks files. It does not push and does not open a pull or merge request.';
const READ_ONLY = 'This step is read-only: do not change any file.';

/** The instructions for one agent step. Only the first step repeats the brief, because all steps share a session. */
export function agentStepSpec(
  brief: DelegationBrief,
  step: DelegationAgentStep,
  stepIndex: number,
  newMessages: readonly AppendedUserMessage[],
  { hasRepository }: { hasRepository: boolean },
): string {
  const sections = [
    ...(stepIndex === 0 ? briefSections(brief) : []),
    ...(stepIndex === 0 && !hasRepository ? [NO_REPOSITORY] : []),
    ...(hasRepository || step.repo ? [sandboxBoundary(step)] : []),
    `## Step ${stepIndex + 1}: ${step.title}`,
    step.instructions,
    ...(step.dod ? [`### Definition of Done\n${step.dod}`] : []),
    ...listSection('### Additional Messages from User (verbatim)', newMessages, ({ sentAt, from, message }) => {
      const sender = from ? ` (${from})` : '';
      return `[${sentAt}]${sender}: ${message}`;
    }),
  ];
  return truncateHeadTail(sections.join('\n\n'), MAX_SPEC_CHARS);
}

function sandboxBoundary({ role, publishPr }: DelegationAgentStep): string {
  let work = publishPr ? PUBLISHED_BY_ORCHESTRATOR : NOT_PUBLISHED;
  if (role === 'researcher') work = READ_ONLY;
  return `## Sandbox boundary\n${NO_GIT_REMOTE} ${work}`;
}

function briefSections({ instructions, userMessage, memorySnippets, skills, attachments }: DelegationBrief): string[] {
  const request = userMessage?.trim();
  return [
    '## Delegation Brief',
    instructions.trim(),
    ...(request ? ['### Original User Request', request] : []),
    ...listSection('### Selected Memory', memorySnippets, snippet => `- ${snippet}`),
    ...listSection('### Skills', skills, skill => `- ${skill}`),
    ...listSection('### Attachments', attachments, ({ name, content, url }) => {
      if (content) return `- ${name}:\n${content}`;
      return url ? `- ${name}: ${url}` : `- ${name}`;
    }),
  ];
}

/** A heading and its items, or nothing when there are no items. */
function listSection<T>(heading: string, items: readonly T[] | undefined, format: (item: T) => string): string[] {
  return items && items.length > 0 ? [heading, ...items.map(format)] : [];
}
