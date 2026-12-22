/**
 * Narrow shell allowlist for STS soft guard (accident prevention, NOT hard isolation:
 * all runs on the same StatefulSet pod share a UID and PVC).
 * Hard isolation belongs to per-user sandboxes (agent-sandbox provider).
 */
export const DEFAULT_STS_BASH_ALLOWLIST: readonly string[] = [
  'git status*',
  'git diff*',
  'git log*',
  'git show*',
  'git branch*',
  'git checkout*',
  'git add*',
  'git reset*',
  'git restore*',
  'git rev-parse*',
  'npm *',
  'npx *',
  'yarn *',
  'pnpm *',
  'node *',
  'tsc *',
  'go *',
  'cargo *',
  'rustc *',
  'pytest*',
  'python3 *',
  'python *',
  'make*',
  'ls',
  'ls *',
  'pwd',
  'cat *',
  'head *',
  'tail *',
  'wc *',
  'grep *',
  'rg *',
  'find *',
  'diff *',
  'mkdir *',
  'cp *',
  'mv *',
  'rm *',
  'touch *',
  'echo *',
  'printf *',
  'sed *',
  'awk *',
  'sort *',
  'uniq *',
  'jq *',
  'test *',
  'true',
  'false',
] as const;

function commandDenyPatterns(cmd: string): string[] {
  // Require whitespace (space/tab) or end-of-string after `cmd` rather than `|` or `)`
  // so quoted regex alternations such as `grep -E "wget|curl|nc" src` and
  // `rg "(curl|wget)" src` are not falsely denied. OpenCode's BashTool parses commands
  // with tree-sitter and evaluates each subcommand individually, while these leading
  // boundaries (` `, `\t`, `\n`, `|`, `;`, `&`, `(`, `{`, `` ` ``) also cover whole-string
  // matching across subshells, pipelines, tabs, and newline-separated commands.
  const patterns: string[] = [];
  for (const prefix of ['', '*/', ...[' ', '\t', '\n', '|', ';', '&', '(', '{', '`'].map(sep => `*${sep}`)]) {
    patterns.push(`${prefix}${cmd}`, `${prefix}${cmd} *`, `${prefix}${cmd}\t*`);
  }
  return patterns;
}

/**
 * Patterns denied even when a command prefix matches the allowlist.
 * Placed after allow entries so OpenCode's last-match-wins rules block obvious
 * cross-directory traversal, shared PVC browsing, network exfiltration, and env dumps.
 */
export const DEFAULT_STS_BASH_DENYLIST: readonly string[] = [
  '*../*',
  '*/workspace/*',
  '*/etc/*',
  '*/proc/*',
  '*/sys/*',
  '*/var/*',
  ...['curl', 'wget', 'ssh', 'scp', 'nc'].flatMap(commandDenyPatterns),
  'env',
  'env *',
  'printenv*',
] as const;

/** Parses `SANDBOX_BASH_EXTRA_ALLOW`, a comma-separated list of allow patterns. */
export function parseExtraBashAllow(raw = ''): string[] {
  return raw
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);
}

/**
 * Builds the OpenCode `permission.bash` rule map for coder runs on STS sandboxes:
 * default-deny (`*`), followed by the narrow allowlist (plus optional
 * `SANDBOX_BASH_EXTRA_ALLOW`), followed by explicit deny patterns and `refsDir`.
 */
export function buildStsBashPermissions(options: {
  refsDir?: string;
  extraAllow?: readonly string[];
} = {}): Record<string, string> {
  const rules: Record<string, string> = { '*': 'deny' };
  for (const pattern of [...DEFAULT_STS_BASH_ALLOWLIST, ...(options.extraAllow ?? [])]) {
    rules[pattern] = 'allow';
  }
  for (const pattern of DEFAULT_STS_BASH_DENYLIST) {
    rules[pattern] = 'deny';
  }
  if (options.refsDir) {
    rules[`*${options.refsDir}*`] = 'deny';
  }
  return rules;
}
