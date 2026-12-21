import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** Direct encryption with a 32-byte key. The encrypted key segment is empty. */
const ALG = 'dir';
/** AES-256-GCM: 12-byte IV, 16-byte authentication tag. */
const ENC = 'A256GCM';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type TicketTrigger = 'user' | 'model';

/**
 * Protected header of a user-authorization ticket.
 * `exp` is a NumericDate (seconds). `trigger` is how the run was started.
 */
export type TicketHeader = {
  alg: typeof ALG;
  enc: typeof ENC;
  workflowId: string;
  requestedBy: string;
  exp: number;
  trigger: TicketTrigger;
};

/** Plaintext inside the ticket. Never log or persist this object. */
export type TicketPayload = {
  /** Present for standard user tickets; optional for offline-only delegation tickets that carry `refreshToken`. */
  accessToken?: string;
  refreshToken?: string;
};

export class TicketError extends Error {
  constructor(
    message: string,
    readonly code: 'malformed' | 'unsupported' | 'auth' | 'invalid',
  ) {
    super(message);
    this.name = 'TicketError';
  }
}

/**
 * Encrypt a ticket as a JWE compact serialization (`alg: dir`, `enc: A256GCM`).
 * The AAD is the ASCII protected-header segment. The result is ciphertext only.
 */
export function encryptTicket(key: Buffer, header: TicketHeader, payload: TicketPayload): string {
  assertKey(key);
  if (header.alg !== ALG || header.enc !== ENC) {
    throw new TicketError('unsupported jwe alg or enc', 'unsupported');
  }
  const protectedHeader = encodeHeader(header);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(protectedHeader, 'ascii'));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [protectedHeader, '', b64url(iv), b64url(ciphertext), b64url(tag)].join('.');
}

/**
 * Decrypt a compact JWE ticket. Rejects a wrong key, a tampered header or
 * ciphertext, and any alg/enc other than `dir` / `A256GCM`.
 */
export function decryptTicket(key: Buffer, compact: string): { header: TicketHeader; payload: TicketPayload } {
  assertKey(key);
  const parts = compact.split('.');
  if (parts.length !== 5) throw new TicketError('jwe must have 5 parts', 'malformed');
  const [protectedHeader, encryptedKey, ivPart, ciphertextPart, tagPart] = parts;
  if (!protectedHeader || encryptedKey !== '' || !ivPart || !ciphertextPart || !tagPart) {
    throw new TicketError('jwe parts are incomplete', 'malformed');
  }
  const header = parseHeader(protectedHeader);
  if (header.alg !== ALG || header.enc !== ENC) {
    throw new TicketError('unsupported jwe alg or enc', 'unsupported');
  }
  const iv = decodePart(ivPart, 'iv');
  const ciphertext = decodePart(ciphertextPart, 'ciphertext');
  const tag = decodePart(tagPart, 'tag');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new TicketError('jwe iv or tag has the wrong length', 'malformed');
  }
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(protectedHeader, 'ascii'));
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new TicketError('jwe authentication failed', 'auth');
  }
  return { header, payload: parsePayload(plaintext.toString('utf8')) };
}

/** Read a JWT `exp` claim (seconds) without verifying the signature. */
export function readJwtExp(token: string): number | undefined {
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const json = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof json.exp === 'number' && Number.isFinite(json.exp) ? json.exp : undefined;
  } catch {
    return undefined;
  }
}

/** Read a JWT `sub` claim without verifying the signature. */
export function readJwtSub(token: string): string | undefined {
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const json = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { sub?: unknown };
    return typeof json.sub === 'string' && json.sub.trim() ? json.sub.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Decode a 32-byte key from base64 or base64url. */
export function decodeExchangeKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (!trimmed) throw new TicketError('encryption key is empty', 'invalid');
  const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(padded)) {
    throw new TicketError('encryption key is not base64 or base64url', 'invalid');
  }
  const key = Buffer.from(padded, 'base64');
  if (key.length !== 32) {
    throw new TicketError(`encryption key must be 32 bytes (got ${key.length})`, 'invalid');
  }
  return key;
}

function assertKey(key: Buffer) {
  if (key.length !== 32) throw new TicketError('encryption key must be 32 bytes', 'invalid');
}

function encodeHeader(header: TicketHeader): string {
  return b64url(
    Buffer.from(
      JSON.stringify({
        alg: header.alg,
        enc: header.enc,
        workflowId: header.workflowId,
        requestedBy: header.requestedBy,
        exp: header.exp,
        trigger: header.trigger,
      }),
      'utf8',
    ),
  );
}

function parseHeader(protectedHeader: string): TicketHeader {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(protectedHeader, 'base64url').toString('utf8'));
  } catch {
    throw new TicketError('jwe protected header is not json', 'malformed');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new TicketError('jwe protected header is not an object', 'malformed');
  }
  const header = parsed as Record<string, unknown>;
  const alg = header.alg;
  const enc = header.enc;
  if (alg !== ALG || enc !== ENC) {
    throw new TicketError('unsupported jwe alg or enc', 'unsupported');
  }
  if (typeof header.workflowId !== 'string' || !header.workflowId) {
    throw new TicketError('jwe workflowId is missing', 'invalid');
  }
  if (typeof header.requestedBy !== 'string' || !header.requestedBy) {
    throw new TicketError('jwe requestedBy is missing', 'invalid');
  }
  if (typeof header.exp !== 'number' || !Number.isFinite(header.exp)) {
    throw new TicketError('jwe exp is missing', 'invalid');
  }
  if (header.trigger !== 'user' && header.trigger !== 'model') {
    throw new TicketError('jwe trigger is missing', 'invalid');
  }
  return {
    alg,
    enc,
    workflowId: header.workflowId,
    requestedBy: header.requestedBy,
    exp: header.exp,
    trigger: header.trigger,
  };
}

function parsePayload(text: string): TicketPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new TicketError('jwe payload is not json', 'invalid');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new TicketError('jwe payload is not an object', 'invalid');
  }
  const body = parsed as Record<string, unknown>;
  if (body.accessToken !== undefined && typeof body.accessToken !== 'string') {
    throw new TicketError('jwe access token is not a string', 'invalid');
  }
  if (body.refreshToken !== undefined && typeof body.refreshToken !== 'string') {
    throw new TicketError('jwe refresh token is not a string', 'invalid');
  }
  const accessToken = typeof body.accessToken === 'string' && body.accessToken ? body.accessToken : undefined;
  const refreshToken = typeof body.refreshToken === 'string' && body.refreshToken ? body.refreshToken : undefined;
  if (!accessToken && !refreshToken) {
    throw new TicketError('jwe payload has no access token or refresh token', 'invalid');
  }
  return {
    ...(accessToken ? { accessToken } : {}),
    ...(refreshToken ? { refreshToken } : {}),
  };
}

function decodePart(part: string, label: string): Buffer {
  try {
    return Buffer.from(part, 'base64url');
  } catch {
    throw new TicketError(`jwe ${label} is not base64url`, 'malformed');
  }
}

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}
