/**
 * Redacts sensitive tokens and embedded basic-auth credentials in URLs so
 * secrets never leak into logs, error messages, or workflow results.
 */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join('[REDACTED]');
  }
  // Belt-and-braces: scrub any https://user:pass@host credential section.
  out = out.replace(/(https?:\/\/[^:@/\s]+:)[^@/\s]+(@)/gi, '$1[REDACTED]$2');
  return out;
}
