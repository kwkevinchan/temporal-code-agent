import { redactSecrets } from '../../domain/security/redact';
import type { BranchUrls, GitRemoteCredential, OpenChangeInput, OpenChangeResult } from '../../usecases/ports/gitHost';

const GITLAB_AUTH = 'access token expired, revoked, or lacks required scopes (write_repository, api)';

export function branchUrlsFor(
  webBase: string, repo: string, baseBranch: string, branch: string, style: 'github' | 'gitlab',
): BranchUrls {
  const base = `${webBase}/${repo}`;
  if (style === 'gitlab') {
    const from = encodeURIComponent(baseBranch);
    const to = encodeURIComponent(branch);
    return { branchUrl: `${base}/-/tree/${branch}`, compareUrl: `${base}/-/compare/${from}...${to}` };
  }
  return { branchUrl: `${base}/tree/${branch}`, compareUrl: `${base}/compare/${baseBranch}...${branch}?expand=1` };
}

export function tokenRemoteCredential(
  baseUrl: string, repo: string, user: string, token: string,
): GitRemoteCredential {
  const parsed = new URL(baseUrl);
  const hostPath = `${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
  const encoded = encodeURIComponent(token);
  return {
    url: `${parsed.protocol}//${user}:${encoded}@${hostPath}/${repo}.git`,
    cleanUrl: `${baseUrl}/${repo}.git`,
    redactTokens: [token, encoded],
  };
}

export function githubApiHeaders(token: string): Record<string, string> {
  return { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'user-agent': 'code-agent-worker' };
}

async function apiError(
  res: Response, secrets: readonly string[], action: string, gitlab: boolean,
): Promise<never> {
  if (gitlab && (res.status === 401 || res.status === 403)) {
    throw new Error(`${action} (HTTP ${res.status}): ${GITLAB_AUTH}`);
  }
  const body = redactSecrets(await res.text().catch(() => ''), secrets).slice(0, 200);
  throw new Error(`${action} (HTTP ${res.status}): ${body}`);
}

/** Fetch JSON. A non-OK response throws with `secrets` scrubbed from the body. */
export async function apiJson<T>(
  fetchImpl: typeof fetch, url: string, init: RequestInit | undefined,
  secrets: readonly string[], action: string,
): Promise<T> {
  const res = await fetchImpl(url, init);
  if (!res.ok) await apiError(res, secrets, action, false);
  return (await res.json()) as T;
}

/**
 * GitLab runs a `/command` line of a description with the rights of the token. Escapes those lines,
 * so that they stay text. Lines of a closed ``` block are not commands and are left as they are.
 */
function escapeQuickActions(description: string): string {
  const lines = description.split('\n');
  let fence = 0;
  return lines
    .map((line, i) => {
      const ticks = /^(`{3,})/.exec(line)?.[1].length ?? 0;
      if (fence) {
        if (ticks >= fence && line.trim().length === ticks) fence = 0;
        return line;
      }
      const closes = (later: string) => later.startsWith('`'.repeat(ticks)) && /^`+\s*$/.test(later);
      // A line with a backtick after the fence is inline code, not the start of a block.
      if (ticks && !line.slice(ticks).includes('`') && lines.slice(i + 1).some(closes)) {
        fence = ticks;
        return line;
      }
      return line.replace(/^(\s*)\/([A-Za-z_])/, '$1\\/$2');
    })
    .join('\n');
}

type Platform = {
  listAction: string;
  createAction: string;
  urlKey: string;
  numberKey: string;
  /** Status returned when another caller created the same change first. */
  raceStatus: number;
  headers(token: string): Record<string, string>;
  changesUrl(apiBase: string, repo: string): string;
  query(repo: string, headBranch: string, baseBranch?: string): Record<string, string>;
  createBody(input: OpenChangeInput, title: string): Record<string, string>;
};

const PLATFORMS: Record<'github' | 'gitlab', Platform> = {
  github: {
    listAction: 'GitHub list PRs failed',
    createAction: 'GitHub create PR failed',
    urlKey: 'html_url',
    numberKey: 'number',
    raceStatus: 422,
    headers: githubApiHeaders,
    changesUrl: (apiBase, repo) => `${apiBase}/repos/${repo}/pulls`,
    query: (repo, headBranch, baseBranch) => ({
      state: 'open',
      head: `${repo.split('/')[0]}:${headBranch}`,
      ...(baseBranch !== undefined ? { base: baseBranch } : {}),
    }),
    createBody: (input, title) => ({ title, head: input.headBranch, base: input.baseBranch, body: input.body ?? '' }),
  },
  gitlab: {
    listAction: 'GitLab list MRs failed',
    createAction: 'GitLab create MR failed',
    urlKey: 'web_url',
    numberKey: 'iid',
    raceStatus: 409,
    headers: token => ({ 'PRIVATE-TOKEN': token }),
    changesUrl: (apiBase, repo) => `${apiBase}/api/v4/projects/${encodeURIComponent(repo)}/merge_requests`,
    query: (_repo, headBranch, baseBranch) => ({
      state: 'opened',
      source_branch: headBranch,
      ...(baseBranch !== undefined ? { target_branch: baseBranch } : {}),
    }),
    createBody: (input, title) => ({
      source_branch: input.headBranch,
      target_branch: input.baseBranch,
      title,
      description: escapeQuickActions(input.body ?? ''),
    }),
  },
};

/** One authenticated connection to the PR (GitHub) or MR (GitLab) API. */
export type ChangeApi = {
  kind: 'github' | 'gitlab';
  fetchImpl: typeof fetch;
  apiBase: string;
  token: string;
};

function changeFrom(item: Record<string, unknown>, { urlKey, numberKey }: Platform): OpenChangeResult {
  const url = item[urlKey];
  const number = item[numberKey];
  return {
    changeUrl: typeof url === 'string' ? url : undefined,
    changeNumber: typeof number === 'number' ? number : undefined,
  };
}

/**
 * Looks up an open PR or MR for `headBranch` without creating one, on any base
 * branch unless `baseBranch` is given. Returns `{}` when none is open.
 */
export async function findOpenChange(
  api: ChangeApi, repo: string, headBranch: string, baseBranch?: string,
): Promise<OpenChangeResult> {
  const platform = PLATFORMS[api.kind];
  const query = new URLSearchParams(platform.query(repo, headBranch, baseBranch));
  const res = await api.fetchImpl(`${platform.changesUrl(api.apiBase, repo)}?${query}`, {
    headers: platform.headers(api.token),
  });
  if (!res.ok) await apiError(res, [api.token], platform.listAction, api.kind === 'gitlab');
  const [first] = (await res.json()) as Array<Record<string, unknown>>;
  const change = first ? changeFrom(first, platform) : {};
  return change.changeUrl ? change : {};
}

/**
 * Opens a PR or MR: reuse an open change, else create, and when another caller
 * created it first look the winner up again.
 */
export async function openChangeIdempotent(api: ChangeApi, input: OpenChangeInput): Promise<OpenChangeResult> {
  const platform = PLATFORMS[api.kind];
  const findExisting = () => findOpenChange(api, input.repo, input.headBranch, input.baseBranch);

  const existing = await findExisting();
  if (existing.changeUrl) return existing;
  const created = await api.fetchImpl(platform.changesUrl(api.apiBase, input.repo), {
    method: 'POST',
    headers: { ...platform.headers(api.token), 'content-type': 'application/json' },
    body: JSON.stringify(platform.createBody(input, input.title.slice(0, 200))),
  });
  if (created.status === platform.raceStatus) {
    const raced = await findExisting();
    if (raced.changeUrl) return raced;
  }
  if (!created.ok) await apiError(created, [api.token], platform.createAction, api.kind === 'gitlab');
  return changeFrom((await created.json()) as Record<string, unknown>, platform);
}
