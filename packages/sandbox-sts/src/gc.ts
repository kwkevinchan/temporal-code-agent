import { readdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { git, removeTree, run } from './git';
import { ROOT, refsDir, sessionDir, sourceFile } from './paths';

const SOURCE_SUFFIX = '.source.json';

const list = (dir: string) => readdir(dir).catch(() => [] as string[]);
const listEntries = (dir: string) => readdir(dir, { withFileTypes: true }).catch(() => []);

/** Removes a directory even when its parent was made read-only. */
async function reclaim(dir: string): Promise<void> {
  await run('chmod', ['u+w', dirname(dir)]).catch(() => {});
  await removeTree(dir);
}

/** Reclaims idle tasks of one `workspaceKey`. Returns the tasks that stay and the ones removed. */
async function collectSessions(key: string, idleBefore: number): Promise<{ live: Set<string>; removed: string[] }> {
  const live = new Set<string>();
  const removed: string[] = [];
  const entries = await listEntries(join(ROOT, 'sessions', key));

  for (const { name } of entries.filter(entry => entry.isDirectory())) {
    const taskDir = sessionDir(key, name);
    const taskStat = await stat(taskDir).catch(() => undefined);
    if (!taskStat) continue;
    if (taskStat.mtimeMs > idleBefore) {
      live.add(name);
      continue;
    }
    await reclaim(taskDir);
    await rm(sourceFile(key, name), { force: true }).catch(() => {});
    await reclaim(refsDir(key, name));
    removed.push(`${key}/${name}`);
  }

  // Remove metadata files whose task directory is gone.
  for (const entry of entries) {
    if (entry.isDirectory() || !entry.name.endsWith(SOURCE_SUFFIX)) continue;
    const taskId = entry.name.slice(0, -SOURCE_SUFFIX.length);
    if (!live.has(taskId)) await rm(sourceFile(key, taskId), { force: true }).catch(() => {});
  }
  return { live, removed };
}

/** Removes reference checkouts whose task is gone, then the directory itself once empty. */
async function collectReferences(key: string, live: Set<string>): Promise<void> {
  const keyDir = join(ROOT, 'refs', key);
  for (const { name } of await listEntries(keyDir)) {
    if (!live.has(name)) await reclaim(join(keyDir, name));
  }
  if ((await list(keyDir)).length === 0) await reclaim(keyDir);
}

/**
 * Removes idle task worktrees (`sessions/<workspaceKey>/<taskId>`) based on
 * each task directory's own mtime rather than the parent `<workspaceKey>`
 * directory mtime, so old tasks under a frequently used `workspaceKey` are
 * reclaimed. Also removes matching `<taskId>.source.json` metadata, matching
 * and orphaned `refs/<workspaceKey>/<taskId>` directories, empty parent
 * directories, and prunes stale git worktree records from mirrors.
 */
export async function collectGarbage(maxAgeMs = 24 * 3600_000, now = Date.now()): Promise<string[]> {
  const removed: string[] = [];
  const liveTasksByKey = new Map<string, Set<string>>();

  for (const key of await list(join(ROOT, 'sessions'))) {
    const keyDir = join(ROOT, 'sessions', key);
    const keyStat = await stat(keyDir).catch(() => undefined);
    if (!keyStat?.isDirectory()) continue;
    const collected = await collectSessions(key, now - maxAgeMs);
    removed.push(...collected.removed);
    if ((await list(keyDir)).length === 0) {
      await reclaim(keyDir);
    } else {
      liveTasksByKey.set(key, collected.live);
    }
  }

  for (const key of await list(join(ROOT, 'refs'))) {
    const live = liveTasksByKey.get(key);
    if (live) await collectReferences(key, live);
    else await reclaim(join(ROOT, 'refs', key));
  }

  for (const mirror of await list(join(ROOT, 'mirrors'))) {
    await git(['worktree', 'prune'], { cwd: join(ROOT, 'mirrors', mirror) }).catch(() => {});
  }
  return removed;
}
