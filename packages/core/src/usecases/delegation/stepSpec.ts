import type { AppendedUserMessage, DelegationAgentStep, DelegationBrief } from '../../domain/delegation/types';
import { MAX_SPEC_CHARS } from '../../domain/shared/constants';
import { truncateHeadTail } from '../../domain/shared/truncate';

/** The instructions for one agent step. Only the first step repeats the brief, because all steps share a session. */
export function agentStepSpec(
  brief: DelegationBrief,
  step: DelegationAgentStep,
  stepIndex: number,
  newMessages: readonly AppendedUserMessage[],
): string {
  const sections = [
    ...(stepIndex === 0 ? briefSections(brief) : []),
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
