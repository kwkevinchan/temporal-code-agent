const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]{6,}/gi;
const LONG_SECRET_RE = /\b(?:(?:sk|rk)[-_]|gh[po]_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9_+/=-]{8,}\b/g;
/** GitLab access tokens. A routable one has more dot-separated parts after the first. */
const GLPAT_RE = /\bglpat-[A-Za-z0-9_+/=-]{8,}(?:\.[A-Za-z0-9_-]+){0,4}/g;

const DEFAULT_MAX_CHARS = 4_000;

const PEM_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PEM_MARKER_RE = /-----(BEGIN|END) [A-Z ]*PRIVATE KEY-----/g;
/**
 * One piece of a key whose END line was cut off: a line that is one base64 word (the line break
 * may be real or escaped by JSON), or, for a key flattened into a title, a base64 word after a space.
 */
const PEM_PIECE_RE =
  /(?:(?:\\r)?\\n|\r?\n)[ \t]*[A-Za-z0-9+/=]+(?=(?:\\r)?\\n|\r?\n|$|")| [A-Za-z0-9+/=]{8,}/y;
const BASIC_AUTH_RE = /https?:\/\/[^:@/\s]+:[^@/\s]+@/i;

/** True when `text` looks like it contains a token, key, or embedded password. */
export function looksLikeSecret(text: string): boolean {
  return [JWT_RE, BEARER_RE, LONG_SECRET_RE, GLPAT_RE, PEM_KEY_RE, BASIC_AUTH_RE].some(re => text.search(re) !== -1);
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

/**
 * Replaces each PEM private key: from its header to the END line that follows before any other
 * header, or else the header and the pieces right after it. Loops instead of one expression,
 * because a repeated group overflows the stack on a large text.
 */
function redactPemKeys(text: string): string {
  const markers = [...text.matchAll(PEM_MARKER_RE)];
  let out = '';
  let done = 0;
  markers.forEach((marker, i) => {
    if (marker[1] !== 'BEGIN') return;
    let end = marker.index + marker[0].length;
    const next = markers[i + 1];
    if (next?.[1] === 'END') {
      end = next.index + next[0].length;
    } else {
      PEM_PIECE_RE.lastIndex = end;
      while (PEM_PIECE_RE.test(text)) end = PEM_PIECE_RE.lastIndex;
    }
    out += `${text.slice(done, marker.index)}[redacted]`;
    done = end;
  });
  return out + text.slice(done);
}

/** Replace exact secrets, bearer tokens, JWTs, and obvious token prefixes. */
export function redactText(input: string, secrets: readonly string[]): string {
  let out = input;
  for (const secret of new Set(secrets)) {
    if (secret && secret.length >= 6) out = out.split(secret).join('[redacted]');
  }
  out = redactPemKeys(out);
  return out
    .replace(JWT_RE, '[redacted]')
    .replace(BEARER_RE, 'Bearer [redacted]')
    .replace(LONG_SECRET_RE, '[redacted]')
    .replace(GLPAT_RE, '[redacted]');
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
