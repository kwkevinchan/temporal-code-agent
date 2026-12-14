import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { GITHUB_BLOCKED_PATHS } from './blockedPaths';
import { redactSecrets } from './redact';
import type { BranchUrls, GitHost, GitRemoteCredential, OpenChangeInput, OpenChangeResult } from './types';

const GITHUB_REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export type GitHubHostOptions = {
  appId: string;
  privateKeyFile?: string;
  privateKeyPem?: string;
  apiUrl?: string;
  webUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

type CachedToken = {
  token: string;
  expiresAtMs: number;
};

function base64Url(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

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
    const m = GITHUB_REPO_RE.exec(repo);
    if (!m) return false;
    return m[1] !== '.' && m[1] !== '..' && m[2] !== '.' && m[2] !== '..';
  }

  branchUrls(repo: string, baseBranch: string, branch: string): BranchUrls {
    const base = `${this.webUrl}/${repo}`;
    return {
      branchUrl: `${base}/tree/${branch}`,
      compareUrl: `${base}/compare/${baseBranch}...${branch}?expand=1`,
    };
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
    const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64Url(
      JSON.stringify({
        iat: nowSec - 60,
        exp: nowSec + 9 * 60,
        iss: this.appId,
      }),
    );
    const signingInput = `${header}.${payload}`;
    const signer = createSign('RSA-SHA256');
    signer.update(signingInput);
    signer.end();
    const signature = base64Url(signer.sign(pem));
    return `${signingInput}.${signature}`;
  }

  private async getInstallationId(repo: string): Promise<number> {
    const cached = this.installationIds.get(repo);
    if (cached !== undefined) return cached;

    const jwt = await this.signAppJwt();
    const res = await this.fetchImpl(`${this.apiUrl}/repos/${repo}/installation`, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${jwt}`,
        'user-agent': 'code-agent-worker',
      },
    });
    if (!res.ok) {
      const body = redactSecrets(await res.text().catch(() => ''), [jwt]);
      throw new Error(`GitHub installation lookup failed for ${repo} (HTTP ${res.status}): ${body.slice(0, 200)}`);
    }
    const data = (await res.json()) as { id?: number };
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
    const res = await this.fetchImpl(
      `${this.apiUrl}/app/installations/${installationId}/access_tokens`,
      {
        method: 'POST',
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${jwt}`,
          'content-type': 'application/json',
          'user-agent': 'code-agent-worker',
        },
        body: JSON.stringify({ repositories: [repoName] }),
      },
    );
    if (!res.ok) {
      const body = redactSecrets(await res.text().catch(() => ''), [jwt]);
      throw new Error(`GitHub installation token exchange failed (HTTP ${res.status}): ${body.slice(0, 200)}`);
    }
    const data = (await res.json()) as { token?: string; expires_at?: string };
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
    const parsed = new URL(this.webUrl);
    const hostPath = `${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
    return {
      url: `${parsed.protocol}//x-access-token:${encodeURIComponent(token)}@${hostPath}/${repo}.git`,
      cleanUrl: `${this.webUrl}/${repo}.git`,
      redactTokens: [token, encodeURIComponent(token)],
    };
  }

  private async findOpenPr(
    repo: string,
    owner: string,
    headBranch: string,
    baseBranch: string,
    token: string,
  ): Promise<OpenChangeResult | undefined> {
    const params = new URLSearchParams({
      state: 'open',
      head: `${owner}:${headBranch}`,
      base: baseBranch,
    });
    const res = await this.fetchImpl(`${this.apiUrl}/repos/${repo}/pulls?${params}`, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'user-agent': 'code-agent-worker',
      },
    });
    if (!res.ok) {
      const body = redactSecrets(await res.text().catch(() => ''), [token]);
      throw new Error(`GitHub list PRs failed (HTTP ${res.status}): ${body.slice(0, 200)}`);
    }
    const prs = (await res.json()) as Array<{ html_url?: string; number?: number }>;
    if (prs.length > 0 && prs[0].html_url) {
      return { changeUrl: prs[0].html_url, changeNumber: prs[0].number };
    }
    return undefined;
  }

  async openChange(input: OpenChangeInput): Promise<OpenChangeResult> {
    const [owner] = input.repo.split('/');
    const token = await this.getInstallationToken(input.repo);

    const existing = await this.findOpenPr(input.repo, owner, input.headBranch, input.baseBranch, token);
    if (existing) return existing;

    const res = await this.fetchImpl(`${this.apiUrl}/repos/${input.repo}/pulls`, {
      method: 'POST',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'user-agent': 'code-agent-worker',
      },
      body: JSON.stringify({
        title: input.title.slice(0, 200),
        head: input.headBranch,
        base: input.baseBranch,
        body: input.body ?? '',
      }),
    });
    if (res.status === 422) {
      const raceExisting = await this.findOpenPr(input.repo, owner, input.headBranch, input.baseBranch, token);
      if (raceExisting) return raceExisting;
    }
    if (!res.ok) {
      const body = redactSecrets(await res.text().catch(() => ''), [token]);
      throw new Error(`GitHub create PR failed (HTTP ${res.status}): ${body.slice(0, 200)}`);
    }
    const created = (await res.json()) as { html_url?: string; number?: number };
    return {
      changeUrl: created.html_url,
      changeNumber: created.number,
    };
  }
}
