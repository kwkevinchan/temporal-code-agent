import { matchesRepoAllowlist } from '../../domain/security/repoAllowlist';
import { isTruthyFlag, parseCommaList } from '../../domain/shared/constants';

/**
 * `REPO_ACCESS_ENABLED` is off unless it is `true`, `1`, `on`, or `yes`.
 * Off keeps a single allowlist and does not check a run repository list.
 */
export function repoAccessEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyFlag(env.REPO_ACCESS_ENABLED);
}

/**
 * Writable repositories: `GIT_WRITABLE_REPOS` union `GIT_ALLOWED_REPOS`.
 * `GIT_ALLOWED_REPOS` stays an alias of the writable list. When both new
 * variables are unset this is exactly today's allowlist.
 */
export function writableRepos(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set([...parseCommaList(env.GIT_WRITABLE_REPOS), ...parseCommaList(env.GIT_ALLOWED_REPOS)])];
}

/** Readable repositories: `GIT_READABLE_REPOS` union the writable list. */
export function readableRepos(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set([...parseCommaList(env.GIT_READABLE_REPOS), ...writableRepos(env)])];
}

export function isWritable(repo: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return matchesRepoAllowlist(repo, writableRepos(env));
}

export function isReadable(repo: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return matchesRepoAllowlist(repo, readableRepos(env));
}
