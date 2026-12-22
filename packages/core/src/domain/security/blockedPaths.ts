export const GITHUB_BLOCKED_PATHS: readonly string[] = ['.github/workflows/**'];

export const GITLAB_BLOCKED_PATHS: readonly string[] = ['.gitlab-ci.yml', '.gitlab/**'];

export const SSH_BLOCKED_PATHS: readonly string[] = [...GITHUB_BLOCKED_PATHS, ...GITLAB_BLOCKED_PATHS];

export function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

/**
 * Converts a POSIX-style glob (`**`, `*`, `?`) into a RegExp matching the full
 * normalized repository-relative path.
 *
 * `**` crosses directories, `*` does not cross `/`, `?` is one character,
 * a trailing `/` means `/**`, and a pattern without `/` matches only at the
 * repository root. `**` alone matches every path.
 */
export function globToRegExp(pattern: string): RegExp {
  let norm = normalizePath(pattern.trim());
  if (norm.endsWith('/')) {
    norm = `${norm}**`;
  }
  let re = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '/' && norm[i + 1] === '*' && norm[i + 2] === '*' && i + 3 === norm.length) {
      // Trailing `/**` matches the directory itself as well as any nested path.
      re += '(?:/.*)?';
      i += 3;
    } else if (ch === '*' && norm[i + 1] === '*') {
      if (norm[i + 2] === '/') {
        // `**/` matches zero or more directories.
        re += '(?:.*/)?';
        i += 3;
      } else {
        re += '.*';
        i += 2;
      }
    } else if (ch === '*') {
      re += '[^/]*';
      i += 1;
    } else if (ch === '?') {
      re += '[^/]';
      i += 1;
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += '$';
  return new RegExp(re);
}

export function findBlockedPaths(
  paths: readonly string[],
  patterns: readonly string[],
): string[] {
  const regexes = patterns.filter(p => p.trim()).map(globToRegExp);
  const matched = paths.map(normalizePath).filter(path => regexes.some(re => re.test(path)));
  return [...new Set(matched)];
}

/**
 * Parses `git diff --cached --name-status -z -M` output and returns every
 * touched path, including BOTH source and destination paths of renames/copies.
 */
export function parseNameStatusZ(output: string): string[] {
  const tokens = output.split('\0');
  const paths = new Set<string>();
  while (tokens.length > 0) {
    const status = tokens.shift();
    if (!status) continue;
    const isRename = status[0] === 'R' || status[0] === 'C';
    for (const path of tokens.splice(0, isRename ? 2 : 1)) {
      if (path) paths.add(normalizePath(path));
    }
  }
  return [...paths];
}
