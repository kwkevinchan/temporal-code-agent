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
/** Line breaks (real, or escaped by JSON at any depth), the headers of an encrypted key, and spaces. */
const PEM_LAYOUT_RE = /(?:Proc-Type|DEK-Info): ?[A-Za-z0-9,-]+|\\+[rnt]|\s+/g;
const BASE64_CHUNK_RE = /^[A-Za-z0-9+/=]*$/;
/** Shorter than a line of a key, longer than almost any word. */
const MIN_KEY_CHUNK_CHARS = 16;
/** An escape, kept as it is, or a run that is long enough to be key material. */
const ESCAPE_OR_BASE64_RUN_RE = /(\\+[rnt])|[A-Za-z0-9+/=]{32,}/g;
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

/** True when the text between two markers reads as a key body: base64 in long pieces. */
function isKeyBody(text: string): boolean {
  const chunks = text.split(PEM_LAYOUT_RE).filter(Boolean);
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  return (
    length % 4 === 0 &&
    chunks.every((chunk, i) => BASE64_CHUNK_RE.test(chunk) && (i === chunks.length - 1 || chunk.length >= MIN_KEY_CHUNK_CHARS))
  );
}

/** The text that stands in for what was removed. `hidden` is the number of characters removed. */
export type RedactionMark = (hidden: number) => string;

const REDACTED: RedactionMark = () => '[redacted]';

/**
 * Replaces each PEM private key: from its header to the END line that follows before any other
 * header, or else the header and the pieces right after it. A block whose content is not a key body
 * stays readable, and only long base64 runs in it are replaced. Loops instead of
 * one expression, because a repeated group overflows the stack on a large text.
 */
function redactPemKeys(text: string, mark: RedactionMark): string {
  const markers = [...text.matchAll(PEM_MARKER_RE)];
  let out = '';
  let done = 0;
  markers.forEach((marker, i) => {
    if (marker[1] !== 'BEGIN') return;
    let end = marker.index + marker[0].length;
    const next = markers[i + 1];
    if (next?.[1] === 'END') {
      const inner = text.slice(end, next.index);
      if (!isKeyBody(inner)) {
        const kept = inner.replace(ESCAPE_OR_BASE64_RUN_RE, (run, escape) => escape ?? mark(run.length));
        out += text.slice(done, end) + kept;
        done = next.index;
        return;
      }
      end = next.index + next[0].length;
    } else {
      PEM_PIECE_RE.lastIndex = end;
      while (PEM_PIECE_RE.test(text)) end = PEM_PIECE_RE.lastIndex;
    }
    out += text.slice(done, marker.index) + mark(end - marker.index);
    done = end;
  });
  return out + text.slice(done);
}

/** Replace exact secrets, bearer tokens, JWTs, and obvious token prefixes. */
export function redactText(input: string, secrets: readonly string[], mark: RedactionMark = REDACTED): string {
  let out = input;
  for (const secret of new Set(secrets)) {
    if (secret && secret.length >= 6) out = out.split(secret).join(mark(secret.length));
  }
  out = redactPemKeys(out, mark);
  const whole = (match: string) => mark(match.length);
  return out
    .replace(JWT_RE, whole)
    .replace(BEARER_RE, match => `Bearer ${mark(match.replace(/^Bearer\s+/i, '').length)}`)
    .replace(LONG_SECRET_RE, whole)
    .replace(GLPAT_RE, whole);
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
