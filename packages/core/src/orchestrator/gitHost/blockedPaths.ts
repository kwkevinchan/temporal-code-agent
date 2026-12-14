export const GITHUB_BLOCKED_PATHS: readonly string[] = ['.github/workflows/**'];

export const GITLAB_BLOCKED_PATHS: readonly string[] = ['.gitlab-ci.yml', '.gitlab/**'];

export const SSH_BLOCKED_PATHS: readonly string[] = [
  '.github/workflows/**',
  '.gitlab-ci.yml',
  '.gitlab/**',
];

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

/**
 * Converts a POSIX-style glob (`**`, `*`, `?`) into a RegExp matching the full
 * normalized repository-relative path.
 */
function globToRegExp(pattern: string): RegExp {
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

export function matchGlob(pattern: string, filePath: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  return globToRegExp(trimmed).test(normalizePath(filePath));
}

export function parseExtraBlockedPaths(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

export function findBlockedPaths(
  paths: readonly string[],
  patterns: readonly string[],
): string[] {
  const active = patterns.map(p => p.trim()).filter(Boolean);
  if (active.length === 0) return [];
  const regexes = active.map(globToRegExp);
  const matched = new Set<string>();
  for (const rawPath of paths) {
    const norm = normalizePath(rawPath);
    if (regexes.some(re => re.test(norm))) {
      matched.add(norm);
    }
  }
  return Array.from(matched);
}

/**
 * Parses `git diff --cached --name-status -z -M` output and returns every
 * touched path, including BOTH source and destination paths of renames/copies.
 */
export function parseNameStatusZ(output: string): string[] {
  const tokens = output.split('\0');
  const paths = new Set<string>();
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i];
    if (!status) {
      i += 1;
      continue;
    }
    const code = status[0];
    if (code === 'R' || code === 'C') {
      const from = tokens[i + 1];
      const to = tokens[i + 2];
      if (from) paths.add(normalizePath(from));
      if (to) paths.add(normalizePath(to));
      i += 3;
    } else {
      const file = tokens[i + 1];
      if (file) paths.add(normalizePath(file));
      i += 2;
    }
  }
  return Array.from(paths);
}
