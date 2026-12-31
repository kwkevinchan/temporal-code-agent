// Loaded by OpenCode in the sandbox. It answers a Git remote, Git host or token command with what
// to do instead, before the permission rules refuse it. The permission rules stay the limit.
// Export only plugin functions: OpenCode refuses any other export.

const COMMAND =
  /(?:^|[;&|\n(){`])\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:git(?:\s+-[Cc]\s+\S+)*\s+(?:commit|push|remote)|gh|glab|curl)(?=$|[\s;&|)`])/;
const TOKEN =
  /\$\{?(?:GITHUB|GITLAB)_TOKEN\b|\bprintenv\b[^;&|\n]*\b(?:GITHUB|GITLAB)_TOKEN\b|\b(?:node|python3?)(?:\s+\S+)*?\s+-[ecp]\b[\s\S]*\b(?:GITHUB|GITLAB)_TOKEN\b/;

/** Quoted text is an argument, such as a search pattern, and not a command. */
const unquoted = command => command.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""');

export const CodeAgentGitGuard = async () => ({
  'tool.execute.before': async (input, output) => {
    const notice = process.env.CODE_AGENT_GIT_NOTICE;
    const command = output.args?.command;
    if (!notice || input.tool !== 'bash' || typeof command !== 'string') return;
    if (COMMAND.test(unquoted(command)) || TOKEN.test(command)) throw new Error(notice);
  },
});
