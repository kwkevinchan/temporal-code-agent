/** Title and description of the pull or merge request that a coder run opens. */

import type { VerifyResult } from './constants';

export const MAX_PR_TITLE_CHARS = 72;
/** Keeps templates and descriptions a small workflow payload. */
export const MAX_PR_TEMPLATE_CHARS = 16_000;
export const MAX_PR_BODY_CHARS = 16_000;

/** Title and description the coder writes; kept out of patches and snapshots. */
export const PR_TITLE_REL = '.code-agent/pr-title.txt';
export const PR_BODY_REL = '.code-agent/pr-body.md';

/** A repository on GitLab keeps `Default.md` here, in any letter case. It is tried before the paths below. */
export const GITLAB_TEMPLATE_DIR = '.gitlab/merge_request_templates';
export const GITHUB_TEMPLATE_PATHS = [
  '.github/pull_request_template.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
  'docs/pull_request_template.md',
  'PULL_REQUEST_TEMPLATE.md',
] as const;

/** Used when neither the input, the repository nor the operator has a template. */
export const DEFAULT_PR_BODY = [
  '## Summary',
  '{{summary}}',
  '```\n{{diffStat}}\n```',
  '## Verification',
  '{{verification}}',
  '## Workflow',
  '{{workflowUrl}}',
].join('\n\n');

export type PrPlaceholders = {
  summary?: string;
  diffStat?: string;
  verification?: string;
  workflowId?: string;
  workflowUrl?: string;
};

const PLACEHOLDER_RE = /\{\{(summary|diffStat|verification|workflowId|workflowUrl)\}\}/g;

/** Plain string replacement in one pass. Other `{{...}}` text stays as it is. */
export function fillPlaceholders(template: string, values: PrPlaceholders): string {
  return template.replace(PLACEHOLDER_RE, (_match, name: keyof PrPlaceholders) => values[name] ?? '');
}

/** Removes line breaks and other control characters. */
function singleLine(text: string): string {
  return text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

/** One line of at most `MAX_PR_TITLE_CHARS` characters. Empty when nothing is left. */
export function shortTitle(text: string): string {
  return Array.from(singleLine(text)).slice(0, MAX_PR_TITLE_CHARS).join('').trimEnd();
}

/** The title from the workflow input, else the one the coder wrote, else the first line of the spec. */
export function changeTitle(explicit: string | undefined, generated: string | undefined, spec: string): string {
  const firstLine = spec.split('\n').find(line => line.trim()) ?? '';
  return singleLine(explicit ?? '') || shortTitle(generated ?? '') || shortTitle(firstLine) || 'code-agent change';
}

/** The `{{verification}}` text of a pull request description. */
export function verificationText(verify: VerifyResult | undefined): string {
  if (!verify) return '';
  if (verify.skipped) return 'skipped (no verify commands configured)';
  return verify.steps.map(step => `- \`${step.command}\`: ${step.ok ? 'passed' : 'failed'}`).join('\n');
}

/** A relative path that does not name a parent directory. Symlinks are checked where the file is read. */
export function isSafeTemplatePath(path: string): boolean {
  return !path.startsWith('/') && !path.includes('\0') && !path.split('/').includes('..');
}
