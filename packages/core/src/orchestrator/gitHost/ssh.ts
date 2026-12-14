import { SSH_BLOCKED_PATHS } from './blockedPaths';
import { branchUrlsFor, isRepoPath } from './common';
import type { BranchUrls, GitHost, GitRemoteCredential, OpenChangeResult } from './types';

export type SshGitHostOptions = {
  sshKeyFile?: string;
  orchestratorDir?: string;
};

/** SSH fallback when `GIT_HOST` is unset: push over SSH and return a compare link, no pull request. */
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
    const knownHosts = `${this.orchestratorDir}/known_hosts`;
    const flags = '-o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new';
    const command = key ? `ssh -i ${key} ${flags} -o UserKnownHostsFile=${knownHosts}` : 'ssh';
    return { url, cleanUrl: url, env: { GIT_SSH_COMMAND: command } };
  }

  branchUrls(repo: string, baseBranch: string, branch: string): BranchUrls {
    return branchUrlsFor('https://github.com', repo, baseBranch, branch, 'github');
  }

  async openChange(): Promise<OpenChangeResult> {
    return {};
  }
}
