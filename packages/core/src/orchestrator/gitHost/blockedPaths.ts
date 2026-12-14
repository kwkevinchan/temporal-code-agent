export const GITHUB_BLOCKED_PATHS: readonly string[] = ['.github/workflows/**'];

export const GITLAB_BLOCKED_PATHS: readonly string[] = ['.gitlab-ci.yml', '.gitlab/**'];

export const SSH_BLOCKED_PATHS: readonly string[] = [...GITHUB_BLOCKED_PATHS, ...GITLAB_BLOCKED_PATHS];

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

/** POSIX glob (`**`, `*`, `?`) matched against the full normalized repo-relative path. */
function globToRegExp(pattern: string): RegExp {
  let norm = normalizePath(pattern.trim());
  if (norm.endsWith('/')) norm = `${norm}**`;
  let re = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '/' && norm[i + 1] === '*' && norm[i + 2] === '*' && i + 3 === norm.length) {
      // Trailing `/**` matches the directory itself as well as any nested path.
      re += '(?:/.*)?';
      i += 3;
    } else if (ch === '*' && norm[i + 1] === '*') {
      // `**/` matches zero or more directories; a bare `**` matches any sequence.
      const dir = norm[i + 2] === '/';
      re += dir ? '(?:.*/)?' : '.*';
      i += dir ? 3 : 2;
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

export function parseExtraBlockedPaths(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map(s => s.trim()).filter(Boolean);
}

export function findBlockedPaths(paths: readonly string[], patterns: readonly string[]): string[] {
  const regexes = patterns.map(p => p.trim()).filter(Boolean).map(globToRegExp);
  const matched = new Set<string>();
  for (const rawPath of paths) {
    const norm = normalizePath(rawPath);
    if (regexes.some(re => re.test(norm))) matched.add(norm);
  }
  return Array.from(matched);
}

/** Paths from `git diff --cached --name-status -z -M`, including both sides of a rename or copy. */
export function parseNameStatusZ(output: string): string[] {
  const tokens = output.split('\0');
  const paths = new Set<string>();
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i];
    if (!status) {
      i += 1;
      continue;
    }
    const rename = status[0] === 'R' || status[0] === 'C';
    if (tokens[i + 1]) paths.add(normalizePath(tokens[i + 1]));
    if (rename && tokens[i + 2]) paths.add(normalizePath(tokens[i + 2]));
    i += rename ? 3 : 2;
  }
  return Array.from(paths);
}
