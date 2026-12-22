import { SSH_BLOCKED_PATHS } from '../../domain/security/blockedPaths';
import { isRepoPath } from '../../domain/shared/repoPath';
import { branchUrlsFor } from './common';
import type { BranchUrls, GitHost, GitRemoteCredential, OpenChangeResult } from '../../usecases/ports/gitHost';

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
    return isRepoPath(repo, 2);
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
    return branchUrlsFor('https://github.com', repo, baseBranch, branch, 'github');
  }

  async openChange(): Promise<OpenChangeResult> {
    return {};
  }

  async findChange(): Promise<OpenChangeResult> {
    return {};
  }
}
