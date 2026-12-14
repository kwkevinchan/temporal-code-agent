import { GitHubHost } from './github';
import { GitLabHost } from './gitlab';
import { SshGitHost } from './ssh';
import type { GitHost } from './types';

export * from './blockedPaths';
export * from './github';
export * from './gitlab';
export * from './redact';
export * from './ssh';
export * from './types';

/**
 * Selects the `GitHost` implementation from `GIT_HOST` (`github` | `gitlab`).
 * Defaults to the legacy SSH fallback when `GIT_HOST` is unset.
 */
export function createGitHostFromEnv(env: NodeJS.ProcessEnv = process.env): GitHost {
  const kind = (env.GIT_HOST ?? '').trim().toLowerCase();
  if (!kind) {
    return new SshGitHost({
      sshKeyFile: env.GIT_SSH_KEY_FILE,
      orchestratorDir: env.ORCHESTRATOR_DIR,
    });
  }
  if (kind === 'github') {
    return new GitHubHost({
      appId: env.GITHUB_APP_ID ?? '',
      privateKeyFile: env.GITHUB_APP_PRIVATE_KEY_FILE,
      apiUrl: env.GITHUB_API_URL,
      webUrl: env.GITHUB_WEB_URL,
    });
  }
  if (kind === 'gitlab') {
    return new GitLabHost({
      baseUrl: env.GITLAB_BASE_URL,
      tokenFile: env.GITLAB_TOKEN_FILE,
    });
  }
  throw new Error(`Unsupported GIT_HOST "${env.GIT_HOST}" (supported: github, gitlab, or unset for SSH)`);
}
