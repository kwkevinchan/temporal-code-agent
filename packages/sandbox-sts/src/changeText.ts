import { ApplicationFailure } from '@temporalio/activity';
import {
  GITHUB_TEMPLATE_PATHS,
  GITLAB_TEMPLATE_DIR,
  MAX_PR_TEMPLATE_CHARS,
  type ChangeTextSettings,
} from '@temporal-code-agent/core/config';
import { truncateHeadTail } from '@temporal-code-agent/core/truncate';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';

const MISSING_CODES = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG', 'EISDIR']);
const DENIED_CODES = new Set(['EACCES', 'EPERM']);

export type ContainedFile = { status: 'ok'; text: string } | { status: 'missing' | 'outside' };

/** Stops at the first symlink of the path, so it never looks behind one. */
async function passesThroughSymlink(workdir: string, rel: string): Promise<boolean> {
  let path = workdir;
  for (const part of rel.split('/')) {
    path = join(path, part);
    const info = await lstat(path).catch(() => undefined);
    if (!info) return false;
    if (info.isSymbolicLink()) return true;
  }
  return false;
}

/** Reads a regular file of the worktree. A symlink that leaves the worktree is `outside` and is not read. */
export async function readContainedFile(workdir: string, rel: string): Promise<ContainedFile> {
  try {
    const root = await realpath(workdir);
    const target = await realpath(join(root, rel));
    if (!target.startsWith(`${root}${sep}`)) return { status: 'outside' };
    if (!(await stat(target)).isFile()) return { status: 'missing' };
    return { status: 'ok', text: await readFile(target, 'utf8') };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (MISSING_CODES.has(code)) return { status: 'missing' };
    // A link into a directory that the sandbox may not read is not a reason to retry the run.
    if (DENIED_CODES.has(code)) return { status: (await passesThroughSymlink(workdir, rel)) ? 'outside' : 'missing' };
    throw error;
  }
}

async function repositoryTemplatePaths(workdir: string): Promise<string[]> {
  const names = await readdir(join(workdir, GITLAB_TEMPLATE_DIR)).catch(() => []);
  const gitlab = names.filter(name => name.toLowerCase() === 'default.md').sort();
  return [...gitlab.map(name => `${GITLAB_TEMPLATE_DIR}/${name}`), ...GITHUB_TEMPLATE_PATHS];
}

const usable = (text: string | undefined): string | undefined =>
  text?.trim() ? truncateHeadTail(text, MAX_PR_TEMPLATE_CHARS) : undefined;

async function repositoryTemplate(workdir: string): Promise<string | undefined> {
  for (const rel of await repositoryTemplatePaths(workdir)) {
    const file = await readContainedFile(workdir, rel);
    if (file.status === 'outside') console.warn(`[pr-template] ${rel} leaves the repository and is skipped`);
    const template = file.status === 'ok' ? usable(file.text) : undefined;
    if (template) return template;
  }
  return undefined;
}

async function operatorTemplate({ templateFile, template }: ChangeTextSettings): Promise<string | undefined> {
  if (templateFile) {
    try {
      const fromFile = usable(await readFile(templateFile, 'utf8'));
      if (fromFile) return fromFile;
    } catch (error) {
      console.warn(`[pr-template] cannot read PR_DESCRIPTION_TEMPLATE_FILE: ${(error as Error).message}`);
    }
  }
  return usable(template);
}

/**
 * The description template of a run: the workflow input, then the repository,
 * then the operator. Undefined when none of them has one.
 */
export async function resolveTemplate(
  workdir: string,
  input: { prTemplate?: string; prTemplatePath?: string },
  settings: ChangeTextSettings,
): Promise<string | undefined> {
  if (input.prTemplate) return usable(input.prTemplate);
  const { prTemplatePath } = input;
  if (prTemplatePath) {
    const file = await readContainedFile(workdir, prTemplatePath);
    if (file.status === 'outside') {
      throw ApplicationFailure.nonRetryable(`prTemplatePath leaves the repository: ${prTemplatePath}`, 'BadInput');
    }
    const template = file.status === 'ok' ? usable(file.text) : undefined;
    if (template) return template;
    console.warn(`[pr-template] ${prTemplatePath} is missing or empty; using the next template`);
  }
  return (await repositoryTemplate(workdir)) ?? (await operatorTemplate(settings));
}
