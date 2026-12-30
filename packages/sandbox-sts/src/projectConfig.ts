import { chmod, lstat, mkdir, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { removeTree } from './git';

/** What `opencode run` still loads from a work directory with `OPENCODE_DISABLE_PROJECT_CONFIG=1`. */
const PROJECT_CONFIG = ['.opencode', 'opencode.json', 'opencode.jsonc'];

/** Where the entries wait. It is next to the work directory, so Git does not see them. */
export const heldConfigDir = (workdir: string) => `${workdir}.held`;

const entry = (path: string) => lstat(path).catch(() => undefined);

export const hasHeldConfig = async (workdir: string) => Boolean(await entry(heldConfigDir(workdir)));

/** Runs `fn` with a writable work directory, and gives it back its mode. */
async function writable(workdir: string, fn: () => Promise<void>): Promise<void> {
  const mode = (await stat(workdir)).mode & 0o7777;
  await chmod(workdir, mode | 0o200);
  try {
    await fn();
  } finally {
    await chmod(workdir, mode);
  }
}

/** Moves a file or directory. A directory must be writable to get a new parent. */
async function move(from: string, to: string): Promise<void> {
  const info = await lstat(from);
  if (info.isDirectory()) await chmod(from, (info.mode & 0o7777) | 0o200);
  await rename(from, to);
}

/** Puts the held entries back. An entry that the work directory has again, stays as it is. */
export async function restoreProjectConfig(workdir: string): Promise<void> {
  if (!(await hasHeldConfig(workdir))) return;
  const held = heldConfigDir(workdir);
  if (await entry(workdir)) {
    await writable(workdir, async () => {
      for (const name of PROJECT_CONFIG) {
        if ((await entry(join(held, name))) && !(await entry(join(workdir, name)))) {
          await move(join(held, name), join(workdir, name));
        }
      }
    });
  }
  await removeTree(held);
}

/** Moves the project configuration out of the work directory until the returned function runs. */
export async function holdProjectConfig(workdir: string): Promise<() => Promise<void>> {
  await restoreProjectConfig(workdir);
  const present: string[] = [];
  for (const name of PROJECT_CONFIG) if (await entry(join(workdir, name))) present.push(name);
  if (present.length > 0) {
    const held = heldConfigDir(workdir);
    await mkdir(held, { recursive: true });
    try {
      await writable(workdir, async () => {
        for (const name of present) await move(join(workdir, name), join(held, name));
      });
    } catch (error) {
      await restoreProjectConfig(workdir);
      throw error;
    }
  }
  return () => restoreProjectConfig(workdir);
}
