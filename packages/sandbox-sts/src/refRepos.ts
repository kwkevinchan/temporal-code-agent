import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BRANCH_RE, isRepoPath } from '@temporal-code-agent/core/config';
import { git, removeTree, run } from './git';
import { getWithRunKey, orchestratorUrl } from './orchestratorHttp';
import { refsDir, sourceFile } from './paths';

const MAX_REF_FLAT_LEN = 200;
const MAX_REF_PREFIX_LEN = 180;

export type ReferenceSync = {
  /** True when GET /repos returned 200. False when the feature is off or the list could not be read. */
  enabled: boolean;
  dir?: string;
  checkedOut: string[];
};

type ReferenceSyncInput = {
  workspaceKey: string;
  taskId: string;
  llmBaseUrl: string;
  runKey: string;
};

type ListedRepo = { repo: string; branch: string; bundleUrl: string };

/**
 * Builds a filesystem-safe directory name under `refs/<workspaceKey>/<taskId>/`
 * for a reference repository. Keeps `owner__name` for normal lengths and caps
 * over-long multi-segment paths with a SHA-256 suffix so `<dir>.branch` and
 * `<dir>.bundle` never exceed Linux's 255-byte filename limit.
 */
export function referenceRepoDirName(repo: string): string {
  const flat = repo.replace(/\//g, '__');
  if (flat.length <= MAX_REF_FLAT_LEN) return flat;
  const digest = createHash('sha256').update(repo).digest('hex').slice(0, 16);
  return `${flat.slice(0, MAX_REF_PREFIX_LEN)}-${digest}`;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : error);

function isListedRepo(item: Partial<Record<keyof ListedRepo, unknown>> | null): item is ListedRepo {
  return (
    typeof item?.repo === 'string' &&
    typeof item.branch === 'string' &&
    typeof item.bundleUrl === 'string' &&
    isRepoPath(item.repo)
  );
}

/** Returns undefined when repository access is off (404) or the list cannot be read. */
async function listGrantedRepos(input: ReferenceSyncInput): Promise<ListedRepo[] | undefined> {
  try {
    const response = await getWithRunKey(`${orchestratorUrl(input.llmBaseUrl)}/repos`, input.runKey, 20_000);
    if (response.status === 404) return undefined;
    if (!response.ok) {
      console.error(`reference repo list failed: ${response.status}`);
      return undefined;
    }
    const { repos } = (await response.json()) as { repos?: unknown };
    return Array.isArray(repos) ? repos.filter(isListedRepo) : [];
  } catch (error) {
    console.error('reference repo list failed', errorText(error));
    return undefined;
  }
}

/**
 * Check out the run's granted repositories under `refs/<workspaceKey>/<taskId>`,
 * outside the worktree. One failed download is logged and skipped.
 * A 404 means repository access is off.
 */
export async function syncReferenceRepos(input: ReferenceSyncInput): Promise<ReferenceSync> {
  const repos = await listGrantedRepos(input);
  if (!repos) return { enabled: false, checkedOut: [] };

  const dir = refsDir(input.workspaceKey, input.taskId);
  await mkdir(dir, { recursive: true });
  const sourceRepo = await readSourceRepo(input.workspaceKey, input.taskId);
  const checkedOut: string[] = [];
  for (const { repo, branch, bundleUrl } of repos) {
    if (repo === sourceRepo) continue;
    const dest = join(dir, referenceRepoDirName(repo));
    const marker = `${dest}.branch`;
    try {
      const current = await readFile(marker, 'utf8').catch(() => '');
      const present = await stat(dest).then(() => true, () => false);
      if (!present || current.trim() !== branch) {
        await checkoutReference(dest, marker, bundleUrl, branch, input.runKey);
      }
      checkedOut.push(repo);
    } catch (error) {
      console.error(`reference repo ${repo} skipped`, errorText(error));
      await removeTree(dest).catch(() => {});
      await rm(marker, { force: true }).catch(() => {});
    }
  }
  return { enabled: true, dir, checkedOut };
}

async function readSourceRepo(workspaceKey: string, taskId: string): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await readFile(sourceFile(workspaceKey, taskId), 'utf8')) as { repo?: unknown };
    return typeof parsed.repo === 'string' ? parsed.repo : undefined;
  } catch {
    return undefined;
  }
}

async function checkoutReference(dest: string, marker: string, bundleUrl: string, branch: string, runKey: string) {
  if (!BRANCH_RE.test(branch) || branch.includes('..')) throw new Error('bad branch');
  await removeTree(dest);
  const response = await getWithRunKey(bundleUrl, runKey, 60_000);
  if (!response.ok) {
    throw new Error(`bundle download failed: ${response.status}`);
  }
  const file = `${dest}.bundle`;
  try {
    await writeFile(file, Buffer.from(await response.arrayBuffer()));
    // A bundle of one branch has that ref and may have no HEAD. --branch checks it out, then detach.
    await git(['clone', '--quiet', '--branch', branch, file, dest]);
    await git(['checkout', '--quiet', '--detach', 'HEAD'], { cwd: dest });
    await writeFile(marker, `${branch}\n`);
    await run('chmod', ['-R', 'a-w', dest]);
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}
