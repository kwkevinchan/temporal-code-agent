import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { GITHUB_BLOCKED_PATHS } from '../../domain/security/blockedPaths';
import { isRepoPath } from '../../domain/shared/repoPath';
import {
  apiJson,
  branchUrlsFor,
  findOpenChange,
  githubApiHeaders,
  openChangeIdempotent,
  tokenRemoteCredential,
  type ChangeApi,
} from './common';
import type { BranchUrls, GitHost, GitRemoteCredential, OpenChangeInput, OpenChangeResult } from '../../usecases/ports/gitHost';

const REFRESH_MARGIN_MS = 5 * 60 * 1000;

type CachedToken = {
  token: string;
  expiresAtMs: number;
};

export type GitHubHostOptions = {
  appId: string;
  privateKeyFile?: string;
  privateKeyPem?: string;
  apiUrl?: string;
  webUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

function deriveWebUrl(apiUrl: string): string {
  const normalized = apiUrl.replace(/\/+$/, '');
  if (normalized === 'https://api.github.com') return 'https://github.com';
  return normalized.replace(/\/api\/v3$/, '');
}

/**
 * GitHub App `GitHost` implementation: mints short-lived RS256 App JWTs,
 * exchanges them for repo-scoped installation access tokens (refreshed before
 * expiry), pushes over HTTPS (`x-access-token`), and opens Pull Requests.
 */
export class GitHubHost implements GitHost {
  readonly name = 'github' as const;
  readonly defaultBlockedPaths = GITHUB_BLOCKED_PATHS;

  private readonly appId: string;
  private readonly privateKeyFile?: string;
  private cachedPem?: string;
  private readonly apiUrl: string;
  private readonly webUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly installationIds = new Map<string, number>();
  private readonly tokens = new Map<string, CachedToken>();

  constructor(options: GitHubHostOptions) {
    if (!options.appId?.trim()) {
      throw new Error('GITHUB_APP_ID is required when GIT_HOST=github');
    }
    if (!options.privateKeyPem && !options.privateKeyFile) {
      throw new Error('GITHUB_APP_PRIVATE_KEY_FILE is required when GIT_HOST=github');
    }
    this.appId = options.appId.trim();
    this.privateKeyFile = options.privateKeyFile;
    this.cachedPem = options.privateKeyPem;
    this.apiUrl = (options.apiUrl || 'https://api.github.com').replace(/\/+$/, '');
    this.webUrl = (options.webUrl || deriveWebUrl(this.apiUrl)).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
  }

  validateRepo(repo: string): boolean {
    return isRepoPath(repo, 2);
  }

  branchUrls(repo: string, baseBranch: string, branch: string): BranchUrls {
    return branchUrlsFor(this.webUrl, repo, baseBranch, branch, 'github');
  }

  private async loadPrivateKey(): Promise<string> {
    if (!this.cachedPem) {
      this.cachedPem = await readFile(this.privateKeyFile!, 'utf8');
    }
    return this.cachedPem;
  }

  private async signAppJwt(): Promise<string> {
    const pem = await this.loadPrivateKey();
    const nowSec = Math.floor(this.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ iat: nowSec - 60, exp: nowSec + 9 * 60, iss: this.appId }),
    ).toString('base64url');
    const signingInput = `${header}.${payload}`;
    const signature = createSign('RSA-SHA256').update(signingInput).end().sign(pem, 'base64url');
    return `${signingInput}.${signature}`;
  }

  private async getInstallationId(repo: string): Promise<number> {
    const cached = this.installationIds.get(repo);
    if (cached !== undefined) return cached;

    const jwt = await this.signAppJwt();
    const data = await apiJson<{ id?: number }>(
      this.fetchImpl,
      `${this.apiUrl}/repos/${repo}/installation`,
      { headers: githubApiHeaders(jwt) },
      [jwt],
      `GitHub installation lookup failed for ${repo}`,
    );
    if (typeof data.id !== 'number') {
      throw new Error(`GitHub installation lookup returned invalid id for ${repo}`);
    }
    this.installationIds.set(repo, data.id);
    return data.id;
  }

  private async getInstallationToken(repo: string): Promise<string> {
    const cached = this.tokens.get(repo);
    if (cached && cached.expiresAtMs - REFRESH_MARGIN_MS > this.now()) {
      return cached.token;
    }

    const installationId = await this.getInstallationId(repo);
    const jwt = await this.signAppJwt();
    const [, repoName] = repo.split('/');
    const data = await apiJson<{ token?: string; expires_at?: string }>(
      this.fetchImpl,
      `${this.apiUrl}/app/installations/${installationId}/access_tokens`,
      {
        method: 'POST',
        headers: { ...githubApiHeaders(jwt), 'content-type': 'application/json' },
        body: JSON.stringify({ repositories: [repoName] }),
      },
      [jwt],
      'GitHub installation token exchange failed',
    );
    if (!data.token) {
      throw new Error('GitHub installation token response missing token');
    }
    const parsedExpiry = data.expires_at ? Date.parse(data.expires_at) : NaN;
    const expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : this.now() + 60 * 60 * 1000;
    this.tokens.set(repo, { token: data.token, expiresAtMs });
    return data.token;
  }

  async getRemoteCredential(repo: string): Promise<GitRemoteCredential> {
    const token = await this.getInstallationToken(repo);
    return tokenRemoteCredential(this.webUrl, repo, 'x-access-token', token);
  }

  private async changeApi(repo: string): Promise<ChangeApi> {
    const token = await this.getInstallationToken(repo);
    return { kind: 'github', fetchImpl: this.fetchImpl, apiBase: this.apiUrl, token };
  }

  async openChange(input: OpenChangeInput): Promise<OpenChangeResult> {
    return openChangeIdempotent(await this.changeApi(input.repo), input);
  }

  async findChange(repo: string, headBranch: string): Promise<OpenChangeResult> {
    return findOpenChange(await this.changeApi(repo), repo, headBranch);
  }
}
