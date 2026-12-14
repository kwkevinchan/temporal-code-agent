/**
 * `opencode run --format json` prints one JSON event per line. The answer is the
 * text the model wrote after its last tool call.
 */
export function parseOpenCode(output: string): string {
  let answer: string[] = [];
  for (const line of output.split('\n')) {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      continue; // not an event
    }
    if (event?.type === 'tool_use') answer = [];
    else if (event?.type === 'text' && typeof event.part?.text === 'string') answer.push(event.part.text);
  }
  const text = answer.join('\n').trim();
  if (!text) throw new Error('The agent finished without an answer');
  return text;
}

/** One line per shell command the agent ran: "$ command -> exit N", for the report. */
export function bashLog(output: string, max = 30): string[] {
  const lines: string[] = [];
  for (const line of output.split('\n')) {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const part = event?.part;
    if (event?.type !== 'tool_use' || part?.tool !== 'bash') continue;
    const state = part.state ?? {};
    const exit = state.metadata?.exit ?? state.metadata?.exitCode ?? state.status ?? '?';
    lines.push(`$ ${String(state.input?.command ?? '?').replace(/\s+/g, ' ').slice(0, 200)} -> exit ${exit}`);
  }
  return lines.slice(0, max);
}
