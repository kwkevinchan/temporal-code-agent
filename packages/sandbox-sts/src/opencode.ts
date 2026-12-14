/**
 * `opencode run --format json` prints one JSON event per line. The answer is the
 * text the model wrote after its last tool call. Shell commands are "$ command -> exit N".
 */
function readOpenCode(output: string, maxBash: number): { answer: string[]; bash: string[] } {
  let answer: string[] = [];
  const bash: string[] = [];
  for (const line of output.split('\n')) {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      continue; // not an event
    }
    const part = event?.part;
    if (event?.type === 'tool_use') {
      answer = [];
      if (part?.tool !== 'bash' || bash.length >= maxBash) continue;
      const state = part.state ?? {};
      const exit = state.metadata?.exit ?? state.metadata?.exitCode ?? state.status ?? '?';
      const command = String(state.input?.command ?? '?').replace(/\s+/g, ' ').slice(0, 200);
      bash.push(`$ ${command} -> exit ${exit}`);
    } else if (event?.type === 'text' && typeof part?.text === 'string') {
      answer.push(part.text);
    }
  }
  return { answer, bash };
}

export function parseOpenCode(output: string): string {
  const text = readOpenCode(output, 0).answer.join('\n').trim();
  if (!text) throw new Error('The agent finished without an answer');
  return text;
}

/** One line per shell command the agent ran, for the report. */
export function bashLog(output: string, max = 30): string[] {
  return readOpenCode(output, max).bash;
}
