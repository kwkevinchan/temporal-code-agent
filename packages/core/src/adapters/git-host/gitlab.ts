import { readFile } from 'node:fs/promises';
import { GITLAB_BLOCKED_PATHS } from '../../domain/security/blockedPaths';
import { isRepoPath } from '../../domain/shared/repoPath';
import {
  branchUrlsFor,
  findOpenChange,
  openChangeIdempotent,
  tokenRemoteCredential,
  type ChangeApi,
} from './common';
import type { BranchUrls, GitHost, GitRemoteCredential, OpenChangeInput, OpenChangeResult } from '../../usecases/ports/gitHost';

export type GitLabHostOptions = {
  baseUrl?: string;
  tokenFile?: string;
  token?: string;
  fetchImpl?: typeof fetch;
};

/**
 * GitLab `GitHost` implementation using a Project or Group Access Token
 * (`write_repository` + `api` scopes). Supports self-hosted instances,
 * multi-level groups (`group/subgroup/project`), HTTPS (`oauth2:<token>`),
 * and idempotent MR creation via the Merge Requests REST API.
 */
export class GitLabHost implements GitHost {
  readonly name = 'gitlab' as const;
  readonly defaultBlockedPaths = GITLAB_BLOCKED_PATHS;

  private readonly baseUrl: string;
  private readonly tokenFile?: string;
  private readonly staticToken?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GitLabHostOptions) {
    if (!options.token && !options.tokenFile) {
      throw new Error('GITLAB_TOKEN_FILE is required when GIT_HOST=gitlab');
    }
    this.baseUrl = (options.baseUrl || 'https://gitlab.com').replace(/\/+$/, '');
    this.tokenFile = options.tokenFile;
    this.staticToken = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  validateRepo(repo: string): boolean {
    return isRepoPath(repo);
  }

  branchUrls(repo: string, baseBranch: string, branch: string): BranchUrls {
    return branchUrlsFor(this.baseUrl, repo, baseBranch, branch, 'gitlab');
  }

  private async loadToken(): Promise<string> {
    const raw = this.staticToken ?? (await readFile(this.tokenFile!, 'utf8'));
    const token = raw.trim();
    if (!token) {
      throw new Error('GitLab access token is empty');
    }
    return token;
  }

  async getRemoteCredential(repo: string): Promise<GitRemoteCredential> {
    return tokenRemoteCredential(this.baseUrl, repo, 'oauth2', await this.loadToken());
  }

  private async changeApi(): Promise<ChangeApi> {
    return { kind: 'gitlab', fetchImpl: this.fetchImpl, apiBase: this.baseUrl, token: await this.loadToken() };
  }

  async openChange(input: OpenChangeInput): Promise<OpenChangeResult> {
    return openChangeIdempotent(await this.changeApi(), input);
  }

  async findChange(repo: string, headBranch: string): Promise<OpenChangeResult> {
    return findOpenChange(await this.changeApi(), repo, headBranch);
  }
}
