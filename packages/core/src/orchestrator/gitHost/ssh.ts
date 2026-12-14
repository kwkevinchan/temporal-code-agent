import { SSH_BLOCKED_PATHS } from './blockedPaths';
import type { BranchUrls, GitHost, GitRemoteCredential, OpenChangeResult } from './types';

const SSH_REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

export type SshGitHostOptions = {
  sshKeyFile?: string;
  orchestratorDir?: string;
};

/**
 * Legacy SSH fallback used when `GIT_HOST` is unset (e.g. local docker compose).
 * Pushes a branch over SSH and returns a compare link without opening a PR.
 */
export class SshGitHost implements GitHost {
  readonly name = 'ssh' as const;
  readonly defaultBlockedPaths = SSH_BLOCKED_PATHS;

  private readonly sshKeyFile?: string;
  private readonly orchestratorDir: string;

  constructor(options: SshGitHostOptions = {}) {
    this.sshKeyFile = options.sshKeyFile;
    this.orchestratorDir = options.orchestratorDir ?? process.env.ORCHESTRATOR_DIR ?? '/tmp/orchestrator';
  }

  validateRepo(repo: string): boolean {
    const m = SSH_REPO_RE.exec(repo);
    if (!m) return false;
    return m[1] !== '.' && m[1] !== '..' && m[2] !== '.' && m[2] !== '..';
  }

  async getRemoteCredential(repo: string): Promise<GitRemoteCredential> {
    const key = this.sshKeyFile ?? process.env.GIT_SSH_KEY_FILE;
    const url = `git@github.com:${repo}.git`;
    return {
      url,
      cleanUrl: url,
      env: {
        GIT_SSH_COMMAND: key
          ? `ssh -i ${key} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${this.orchestratorDir}/known_hosts`
          : 'ssh',
      },
    };
  }

  branchUrls(repo: string, baseBranch: string, branch: string): BranchUrls {
    const base = `https://github.com/${repo}`;
    return {
      branchUrl: `${base}/tree/${branch}`,
      compareUrl: `${base}/compare/${baseBranch}...${branch}?expand=1`,
    };
  }

  async openChange(): Promise<OpenChangeResult> {
    return {};
  }
}
