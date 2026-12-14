export type GitRemoteCredential = {
  /** Authenticated clone/fetch/push URL (may contain an ephemeral token). */
  url: string;
  /** Unauthenticated canonical remote URL safe to persist in `.git/config`. */
  cleanUrl: string;
  /** Optional extra environment variables for git subprocesses (e.g. GIT_SSH_COMMAND). */
  env?: Record<string, string>;
  /** Secret substrings that must be scrubbed from any git stderr or error output. */
  redactTokens?: string[];
};

export type BranchUrls = {
  branchUrl: string;
  compareUrl: string;
};

export type OpenChangeInput = {
  repo: string;
  baseBranch: string;
  headBranch: string;
  title: string;
  body?: string;
};

export type OpenChangeResult = {
  changeUrl?: string;
  changeNumber?: number;
};

/**
 * Abstraction over Git hosting providers (GitHub App, GitLab access token,
 * and SSH fallback). Core git operations depend only on this interface.
 */
export interface GitHost {
  readonly name: 'github' | 'gitlab' | 'ssh';
  readonly defaultBlockedPaths: readonly string[];
  validateRepo(repo: string): boolean;
  getRemoteCredential(repo: string): Promise<GitRemoteCredential>;
  branchUrls(repo: string, baseBranch: string, branch: string): BranchUrls;
  openChange(input: OpenChangeInput): Promise<OpenChangeResult>;
  /** Look up an existing open PR/MR for `headBranch` without creating one. */
  findChange(repo: string, headBranch: string): Promise<OpenChangeResult>;
}
