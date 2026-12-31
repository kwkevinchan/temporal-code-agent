import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { isRecord } from '../../domain/shared/record';
import type { TicketTrigger } from '../../usecases/ports/tokenExchange';

export type { TicketTrigger };

/** Direct encryption with a 32-byte key. The encrypted key segment is empty. */
const ALG = 'dir';
/** AES-256-GCM: 12-byte IV, 16-byte authentication tag. */
const ENC = 'A256GCM';
const IV_BYTES = 12;
const TAG_BYTES = 16;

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
  const iv = Buffer.from(ivPart, 'base64url');
  const ciphertext = Buffer.from(ciphertextPart, 'base64url');
  const tag = Buffer.from(tagPart, 'base64url');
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

/** Reads one JWT claim without verifying the signature. */
function readJwtClaim(token: string, claim: 'exp' | 'sub' | 'typ'): unknown {
  try {
    const body: unknown = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return isRecord(body) ? body[claim] : undefined;
  } catch {
    return undefined;
  }
}

/** Read a JWT `exp` claim (seconds) without verifying the signature. */
export function readJwtExp(token: string): number | undefined {
  const exp = readJwtClaim(token, 'exp');
  return typeof exp === 'number' && Number.isFinite(exp) ? exp : undefined;
}

/** Read a JWT `sub` claim without verifying the signature. */
export function readJwtSub(token: string): string | undefined {
  const sub = readJwtClaim(token, 'sub');
  return typeof sub === 'string' ? sub.trim() || undefined : undefined;
}

/** Read a JWT `typ` payload claim without verifying the signature. `undefined` for anything but a 3-part JWT. */
export function readJwtTyp(token: string): string | undefined {
  if (token.split('.').length !== 3) return undefined;
  const typ = readJwtClaim(token, 'typ');
  return typeof typ === 'string' && typ ? typ : undefined;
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

function encodeHeader({ alg, enc, workflowId, requestedBy, exp, trigger }: TicketHeader): string {
  return b64url(Buffer.from(JSON.stringify({ alg, enc, workflowId, requestedBy, exp, trigger }), 'utf8'));
}

function parseHeader(protectedHeader: string): TicketHeader {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(protectedHeader, 'base64url').toString('utf8'));
  } catch {
    throw new TicketError('jwe protected header is not json', 'malformed');
  }
  if (!isRecord(parsed)) {
    throw new TicketError('jwe protected header is not an object', 'malformed');
  }
  const { alg, enc, workflowId, requestedBy, exp, trigger } = parsed;
  if (alg !== ALG || enc !== ENC) {
    throw new TicketError('unsupported jwe alg or enc', 'unsupported');
  }
  if (typeof workflowId !== 'string' || !workflowId) {
    throw new TicketError('jwe workflowId is missing', 'invalid');
  }
  if (typeof requestedBy !== 'string' || !requestedBy) {
    throw new TicketError('jwe requestedBy is missing', 'invalid');
  }
  if (typeof exp !== 'number' || !Number.isFinite(exp)) {
    throw new TicketError('jwe exp is missing', 'invalid');
  }
  if (trigger !== 'user' && trigger !== 'model') {
    throw new TicketError('jwe trigger is missing', 'invalid');
  }
  return { alg, enc, workflowId, requestedBy, exp, trigger };
}

function parsePayload(text: string): TicketPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new TicketError('jwe payload is not json', 'invalid');
  }
  if (!isRecord(parsed)) {
    throw new TicketError('jwe payload is not an object', 'invalid');
  }
  const { accessToken, refreshToken } = parsed;
  if (accessToken !== undefined && typeof accessToken !== 'string') {
    throw new TicketError('jwe access token is not a string', 'invalid');
  }
  if (refreshToken !== undefined && typeof refreshToken !== 'string') {
    throw new TicketError('jwe refresh token is not a string', 'invalid');
  }
  if (!accessToken && !refreshToken) {
    throw new TicketError('jwe payload has no access token or refresh token', 'invalid');
  }
  return {
    ...(accessToken ? { accessToken } : {}),
    ...(refreshToken ? { refreshToken } : {}),
  };
}

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}
