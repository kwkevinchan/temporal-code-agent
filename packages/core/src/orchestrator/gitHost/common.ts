import { redactSecrets } from './redact';
import type { BranchUrls, GitRemoteCredential, OpenChangeInput, OpenChangeResult } from './types';

const SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;
const GITLAB_AUTH = 'access token expired, revoked, or lacks required scopes (write_repository, api)';

/** `owner/name` when `exactSegments` is set; otherwise `group/.../name`. Rejects `.` and `..`. */
export function isRepoPath(repo: string, exactSegments?: number): boolean {
  const parts = repo.split('/');
  const countOk = exactSegments === undefined || parts.length === exactSegments;
  return parts.length >= 2 && countOk && parts.every(part => part !== '.' && part !== '..' && SEGMENT_RE.test(part));
}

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

function changeFrom(item: Record<string, unknown>, urlKey: string, numberKey: string): OpenChangeResult {
  const url = item[urlKey];
  const number = item[numberKey];
  return {
    changeUrl: typeof url === 'string' ? url : undefined,
    changeNumber: typeof number === 'number' ? number : undefined,
  };
}

/**
 * Opens a PR (GitHub, race 422) or MR (GitLab, race 409): reuse an open change, else create,
 * and on that race status look the winner up again.
 */
export async function openChangeIdempotent(
  kind: 'github' | 'gitlab', fetchImpl: typeof fetch, apiBase: string, token: string, input: OpenChangeInput,
): Promise<OpenChangeResult> {
  const github = kind === 'github';
  const project = encodeURIComponent(input.repo);
  const title = input.title.slice(0, 200);
  const query = new URLSearchParams(github
    ? { state: 'open', head: `${input.repo.split('/')[0]}:${input.headBranch}`, base: input.baseBranch }
    : { state: 'opened', source_branch: input.headBranch, target_branch: input.baseBranch });
  const root = github
    ? `${apiBase}/repos/${input.repo}/pulls`
    : `${apiBase}/api/v4/projects/${project}/merge_requests`;
  const headers = github ? githubApiHeaders(token) : { 'PRIVATE-TOKEN': token };
  const body = github
    ? { title, head: input.headBranch, base: input.baseBranch, body: input.body ?? '' }
    : { source_branch: input.headBranch, target_branch: input.baseBranch, title, description: input.body ?? '' };
  const urlKey = github ? 'html_url' : 'web_url';
  const numberKey = github ? 'number' : 'iid';
  const listAction = github ? 'GitHub list PRs failed' : 'GitLab list MRs failed';
  const createAction = github ? 'GitHub create PR failed' : 'GitLab create MR failed';

  const findExisting = async (): Promise<OpenChangeResult | undefined> => {
    const res = await fetchImpl(`${root}?${query}`, { headers });
    if (!res.ok) await apiError(res, [token], listAction, !github);
    const items = (await res.json()) as Array<Record<string, unknown>>;
    const first = items[0];
    if (!first || typeof first[urlKey] !== 'string' || !first[urlKey]) return undefined;
    return changeFrom(first, urlKey, numberKey);
  };

  const existing = await findExisting();
  if (existing) return existing;
  const created = await fetchImpl(root, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (created.status === (github ? 422 : 409)) {
    const raced = await findExisting();
    if (raced) return raced;
  }
  if (!created.ok) await apiError(created, [token], createAction, !github);
  return changeFrom((await created.json()) as Record<string, unknown>, urlKey, numberKey);
}

/**
 * Looks up an open PR (GitHub) or MR (GitLab) for `headBranch` without creating one.
 * Returns `{}` when none is open.
 */
export async function findOpenChange(
  kind: 'github' | 'gitlab',
  fetchImpl: typeof fetch,
  apiBase: string,
  token: string,
  repo: string,
  headBranch: string,
): Promise<OpenChangeResult> {
  const github = kind === 'github';
  const project = encodeURIComponent(repo);
  const query = new URLSearchParams(
    github
      ? { state: 'open', head: `${repo.split('/')[0]}:${headBranch}` }
      : { state: 'opened', source_branch: headBranch },
  );
  const root = github
    ? `${apiBase}/repos/${repo}/pulls`
    : `${apiBase}/api/v4/projects/${project}/merge_requests`;
  const headers = github ? githubApiHeaders(token) : { 'PRIVATE-TOKEN': token };
  const urlKey = github ? 'html_url' : 'web_url';
  const numberKey = github ? 'number' : 'iid';
  const listAction = github ? 'GitHub list PRs failed' : 'GitLab list MRs failed';
  const res = await fetchImpl(`${root}?${query}`, { headers });
  if (!res.ok) await apiError(res, [token], listAction, !github);
  const items = (await res.json()) as Array<Record<string, unknown>>;
  const first = items[0];
  if (!first || typeof first[urlKey] !== 'string' || !first[urlKey]) return {};
  return changeFrom(first, urlKey, numberKey);
}
