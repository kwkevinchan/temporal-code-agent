import { isRepoPath, isRepoSegment } from '../shared/repoPath';

/**
 * Matches a concrete repository path against one allowlist entry:
 * - Exact path (`owner/repo`, `corp/sub/repo`)
 * - Single-level wildcard (`owner/*`, `corp/team/*`): exactly one segment under the prefix
 * - Recursive wildcard (`corp/platform/**`): one or more segments under the prefix
 *
 * Bare wildcards (`*`, `**`, `/*`, `/**`), empty prefixes, middle/partial wildcards
 * (`a/*\/b`, `org/app-*`), and invalid candidate paths (`..`, `//`, leading/trailing `/`)
 * never match.
 */
export function matchesRepoPattern(repo: string, rawPattern: string): boolean {
  if (!isRepoPath(repo)) return false;
  const pattern = rawPattern.trim();
  const patternParts = pattern.split('/');
  if (patternParts.length < 2) return false;

  const last = patternParts[patternParts.length - 1];
  const wildcard = last === '*' || last === '**';
  const literalParts = wildcard ? patternParts.slice(0, -1) : patternParts;
  if (!literalParts.every(isRepoSegment)) return false;
  if (!wildcard) return repo === pattern;

  const repoParts = repo.split('/');
  const extraSegments = repoParts.length - literalParts.length;
  const depthOk = last === '*' ? extraSegments === 1 : extraSegments >= 1;
  return depthOk && literalParts.every((segment, index) => repoParts[index] === segment);
}

/** Returns true when `repo` matches any allowlist entry in `patterns`. */
export function matchesRepoAllowlist(repo: string, patterns: readonly string[]): boolean {
  return patterns.some(pattern => matchesRepoPattern(repo, pattern));
}
