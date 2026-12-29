const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]{6,}/gi;
const LONG_SECRET_RE = /\b(?:(?:sk|rk)[-_]|gh[po]_|github_pat_|glpat-|xox[baprs]-|AKIA)[A-Za-z0-9_+/=-]{8,}\b/g;

const DEFAULT_MAX_CHARS = 4_000;

const PEM_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
/** The whole key: up to the END line, or the base64 text after a header whose key was cut off. */
const PEM_BLOCK_RE =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|[A-Za-z0-9+/=\s]*)/g;
const BASIC_AUTH_RE = /https?:\/\/[^:@/\s]+:[^@/\s]+@/i;

/** True when `text` looks like it contains a token, key, or embedded password. */
export function looksLikeSecret(text: string): boolean {
  return [JWT_RE, BEARER_RE, LONG_SECRET_RE, PEM_KEY_RE, BASIC_AUTH_RE].some(re => text.search(re) !== -1);
}

/**
 * Redacts sensitive tokens and embedded basic-auth credentials in URLs so
 * secrets never leak into logs, error messages, or workflow results.
 */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('[REDACTED]');
  }
  // Belt-and-braces: scrub any https://user:pass@host credential section.
  return out.replace(/(https?:\/\/[^:@/\s]+:)[^@/\s]+(@)/gi, '$1[REDACTED]$2');
}

/** Replace exact secrets, bearer tokens, JWTs, and obvious token prefixes. */
export function redactText(input: string, secrets: readonly string[]): string {
  let out = input;
  for (const secret of new Set(secrets)) {
    if (secret && secret.length >= 6) out = out.split(secret).join('[redacted]');
  }
  out = out.replace(PEM_BLOCK_RE, '[redacted]');
  return out.replace(JWT_RE, '[redacted]').replace(BEARER_RE, 'Bearer [redacted]').replace(LONG_SECRET_RE, '[redacted]');
}

/**
 * Redact first, then truncate. The stored value stays JSON when the redacted
 * text still parses; otherwise it is a preview object.
 */
export function redactForLog(value: unknown, secrets: readonly string[], maxChars = DEFAULT_MAX_CHARS): unknown {
  let json: string;
  try {
    json = JSON.stringify(value) ?? 'null';
  } catch {
    json = '"[unserializable]"';
  }
  const redacted = redactText(json, secrets);
  if (redacted.length <= maxChars) {
    try {
      return JSON.parse(redacted);
    } catch {
      return { truncated: true, preview: redacted };
    }
  }
  return { truncated: true, preview: redacted.slice(0, maxChars) };
}
