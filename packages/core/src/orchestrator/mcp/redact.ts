const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]{6,}/gi;
const LONG_SECRET_RE = /\b(?:sk|rk|ghp|gho|github_pat|xox[baprs]|AKIA)[A-Za-z0-9_+/=-]{8,}\b/g;

const DEFAULT_MAX_CHARS = 4_000;

const PEM_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const BASIC_AUTH_RE = /https?:\/\/[^:@/\s]+:[^@/\s]+@/i;

/** True when `text` looks like it contains a token, key, or embedded password. */
export function looksLikeSecret(text: string): boolean {
  JWT_RE.lastIndex = 0;
  BEARER_RE.lastIndex = 0;
  LONG_SECRET_RE.lastIndex = 0;
  return (
    JWT_RE.test(text) ||
    BEARER_RE.test(text) ||
    LONG_SECRET_RE.test(text) ||
    PEM_KEY_RE.test(text) ||
    BASIC_AUTH_RE.test(text)
  );
}

/** Replace exact secrets, bearer tokens, JWTs, and obvious token prefixes. */
export function redactText(input: string, secrets: readonly string[]): string {
  let out = input;
  const seen = new Set<string>();
  for (const secret of secrets) {
    if (!secret || secret.length < 6 || seen.has(secret)) continue;
    seen.add(secret);
    out = out.split(secret).join('[redacted]');
  }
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
