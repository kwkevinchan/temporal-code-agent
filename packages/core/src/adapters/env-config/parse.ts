export function parsePositiveInt(raw: string, name: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return parsed;
}

/** The orchestrator serves its LLM proxy under `/v1` and every other route next to it. */
export function orchestratorBaseUrl(llmPublicUrl: string): string {
  return llmPublicUrl.replace(/\/v1\/?$/, '');
}
