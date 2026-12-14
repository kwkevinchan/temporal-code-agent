import { readFile } from 'node:fs/promises';
import { GITLAB_BLOCKED_PATHS } from './blockedPaths';
import { redactSecrets } from './redact';
import type { BranchUrls, GitHost, GitRemoteCredential, OpenChangeInput, OpenChangeResult } from './types';

const SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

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
    const parts = repo.split('/');
    if (parts.length < 2) return false;
    return parts.every(p => p !== '.' && p !== '..' && SEGMENT_RE.test(p));
  }

  branchUrls(repo: string, baseBranch: string, branch: string): BranchUrls {
    const base = `${this.baseUrl}/${repo}`;
    return {
      branchUrl: `${base}/-/tree/${branch}`,
      compareUrl: `${base}/-/compare/${encodeURIComponent(baseBranch)}...${encodeURIComponent(branch)}`,
    };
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
    const token = await this.loadToken();
    const parsed = new URL(this.baseUrl);
    const hostPath = `${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
    const encoded = encodeURIComponent(token);
    return {
      url: `${parsed.protocol}//oauth2:${encoded}@${hostPath}/${repo}.git`,
      cleanUrl: `${this.baseUrl}/${repo}.git`,
      redactTokens: [token, encoded],
    };
  }

  private handleAuthError(status: number, body: string, token: string, action: string): never {
    if (status === 401 || status === 403) {
      throw new Error(
        `GitLab ${action} failed (HTTP ${status}): access token expired, revoked, or lacks required scopes (write_repository, api)`,
      );
    }
    throw new Error(
      `GitLab ${action} failed (HTTP ${status}): ${redactSecrets(body, [token]).slice(0, 200)}`,
    );
  }

  private async findOpenMr(
    repo: string,
    headBranch: string,
    baseBranch: string,
    token: string,
  ): Promise<OpenChangeResult | undefined> {
    const projectId = encodeURIComponent(repo);
    const params = new URLSearchParams({
      state: 'opened',
      source_branch: headBranch,
      target_branch: baseBranch,
    });
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v4/projects/${projectId}/merge_requests?${params}`,
      {
        headers: { 'PRIVATE-TOKEN': token },
      },
    );
    if (!res.ok) {
      this.handleAuthError(res.status, await res.text().catch(() => ''), token, 'list MRs');
    }
    const mrs = (await res.json()) as Array<{ web_url?: string; iid?: number }>;
    if (mrs.length > 0 && mrs[0].web_url) {
      return { changeUrl: mrs[0].web_url, changeNumber: mrs[0].iid };
    }
    return undefined;
  }

  async openChange(input: OpenChangeInput): Promise<OpenChangeResult> {
    const token = await this.loadToken();
    const existing = await this.findOpenMr(input.repo, input.headBranch, input.baseBranch, token);
    if (existing) return existing;

    const projectId = encodeURIComponent(input.repo);
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v4/projects/${projectId}/merge_requests`,
      {
        method: 'POST',
        headers: {
          'PRIVATE-TOKEN': token,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          source_branch: input.headBranch,
          target_branch: input.baseBranch,
          title: input.title.slice(0, 200),
          description: input.body ?? '',
        }),
      },
    );
    if (res.status === 409) {
      const raceExisting = await this.findOpenMr(input.repo, input.headBranch, input.baseBranch, token);
      if (raceExisting) return raceExisting;
    }
    if (!res.ok) {
      this.handleAuthError(res.status, await res.text().catch(() => ''), token, 'create MR');
    }
    const created = (await res.json()) as { web_url?: string; iid?: number };
    return {
      changeUrl: created.web_url,
      changeNumber: created.iid,
    };
  }
}
