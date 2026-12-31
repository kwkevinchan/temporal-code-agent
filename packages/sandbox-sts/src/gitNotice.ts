import { randomUUID } from 'node:crypto';
import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The OpenCode plugin that answers a Git command with `gitNotice`. */
export const GIT_GUARD_PATH = join(__dirname, '..', 'assets', 'opencode-git-guard.mjs');
export const GIT_GUARD_URL = pathToFileURL(GIT_GUARD_PATH).href;

const NO_CREDENTIALS = 'This sandbox has no Git credentials';
const DO_NOT = 'Do not run git commit, git push, git remote, gh, glab or curl, and do not look for a token.';

/** What the model reads instead of a permission error. */
export function gitNotice(opensPullRequest: boolean): string {
  return opensPullRequest
    ? `${NO_CREDENTIALS}. ${DO_NOT} Leave your changed files in place and finish: ` +
        'the orchestrator commits, pushes and opens the pull or merge request.'
    : `${NO_CREDENTIALS}, and this step does not push or open a pull or merge request. ${DO_NOT} ` +
        'Finish your file changes and report them.';
}

const prepared = new Map<string, Promise<void>>();

/**
 * OpenCode installs its plugin SDK into its config directory before it loads a plugin, and waits
 * for that, which takes more than a minute without a package registry. The guard needs no SDK, so
 * this records the dependency as present. An existing setup is left alone. It relies on how
 * `opencode-ai@1.19.6` (see the Dockerfile) checks the directory, so check it again on an upgrade.
 */
export function skipPluginSdkInstall(env: NodeJS.ProcessEnv): Promise<void> {
  const dir = join(env.XDG_CONFIG_HOME || join(env.HOME || '/tmp', '.config'), 'opencode');
  // Tasks of one sandbox start at the same time and share the directory.
  let pending = prepared.get(dir);
  if (!pending) {
    pending = recordPluginSdk(dir).catch(error => {
      prepared.delete(dir);
      throw error;
    });
    prepared.set(dir, pending);
  }
  return pending;
}

const exists = (path: string) => stat(path).then(() => true, () => false);

/** Never leaves a half-written file for another OpenCode process to read. */
async function writeWhole(path: string, content: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, content);
  await rename(temporary, path);
}

async function recordPluginSdk(dir: string): Promise<void> {
  const manifest = join(dir, 'package.json');
  if (await exists(manifest)) return;
  const dependencies = { '@opencode-ai/plugin': '*' };
  await mkdir(join(dir, 'node_modules'), { recursive: true });
  await writeWhole(join(dir, 'package-lock.json'), JSON.stringify({ packages: { '': { dependencies } } }));
  // Written last, so that a half-written setup is completed by the next run.
  await writeWhole(manifest, JSON.stringify({ dependencies }));
}
