import { createHmac, timingSafeEqual } from 'node:crypto';

/** Maximum lifetime of a v1 async-task grant, in seconds (5 minutes). */
export const ASYNC_TASK_GRANT_MAX_TTL_SECONDS = 300;

/** Allowed clock skew for `issuedAt` in the future, in milliseconds (1 minute). */
const CLOCK_SKEW_MS = 60_000;

const CLAIM_KEYS = [
  'action',
  'approvedBy',
  'audience',
  'correlationId',
  'expiresAt',
  'issuedAt',
  'jti',
  'requestedBy',
  'taskId',
] as const;

export type AsyncTaskGrantClaims = {
  jti: string;
  taskId: string;
  requestedBy: string;
  approvedBy: string;
  action: string;
  audience: string;
  issuedAt: string;
  expiresAt: string;
  correlationId: string;
};

export type AsyncTaskGrantBinding = {
  audience: string;
  action: string;
  taskId?: string;
  requestedBy?: string;
  approvedBy?: string;
};

export type AsyncTaskGrantFailure =
  | 'malformed'
  | 'signature'
  | 'expired'
  | 'binding';

export type AsyncTaskGrantResult =
  | { ok: true; claims: AsyncTaskGrantClaims }
  | { ok: false; reason: AsyncTaskGrantFailure };

/**
 * Signs `claims` into the compact v1 Backstage AI Chat async-task grant format:
 * `v1.<base64url(canonicalJson(claims))>.<base64url(HMAC-SHA256(secret, payload))>`.
 */
export function mintV1AsyncTaskGrant(args: {
  secret: string;
  claims: AsyncTaskGrantClaims;
}): string {
  if (args.secret.length < 32) {
    throw new Error('The grant secret must be at least 32 characters.');
  }
  const claims = canonicalClaims(args.claims);
  const issued = Date.parse(claims.issuedAt);
  const expires = Date.parse(claims.expiresAt);
  if (
    !Number.isFinite(issued) ||
    !Number.isFinite(expires) ||
    expires <= issued
  ) {
    throw new Error('The grant expiry must be after it was issued.');
  }
  if (expires - issued > ASYNC_TASK_GRANT_MAX_TTL_SECONDS * 1000) {
    throw new Error(
      `A grant may live at most ${ASYNC_TASK_GRANT_MAX_TTL_SECONDS} seconds.`,
    );
  }
  const payload = Buffer.from(canonicalJson(claims), 'utf8');
  const signature = hmacSha256(args.secret, payload);
  return `v1.${payload.toString('base64url')}.${signature.toString('base64url')}`;
}

/**
 * Verifies a compact v1 Backstage AI Chat async-task grant (`v1.<payload>.<sig>`).
 *
 * Signature verification runs before JSON parsing, expiry, and binding checks
 * using a constant-time comparison. Stateless: callers must track `jti` until
 * `expiresAt` to prevent replay.
 */
export function verifyV1AsyncTaskGrant(args: {
  secret: string;
  token: string;
  now: Date;
  binding: AsyncTaskGrantBinding;
}): AsyncTaskGrantResult {
  if (args.secret.length < 32) return { ok: false, reason: 'malformed' };
  const parts = args.token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') {
    return { ok: false, reason: 'malformed' };
  }
  const payload = base64UrlToBuffer(parts[1]);
  const signature = base64UrlToBuffer(parts[2]);
  if (!payload || !signature) return { ok: false, reason: 'malformed' };

  const expected = hmacSha256(args.secret, payload);
  if (
    signature.length !== expected.length ||
    !timingSafeEqual(signature, expected)
  ) {
    return { ok: false, reason: 'signature' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const claims = readClaims(parsed);
  if (!claims) return { ok: false, reason: 'malformed' };

  const expires = Date.parse(claims.expiresAt);
  if (!Number.isFinite(expires) || args.now.getTime() >= expires) {
    return { ok: false, reason: 'expired' };
  }

  const issued = Date.parse(claims.issuedAt);
  if (
    expires <= issued ||
    issued > args.now.getTime() + CLOCK_SKEW_MS ||
    expires - issued > ASYNC_TASK_GRANT_MAX_TTL_SECONDS * 1000
  ) {
    return { ok: false, reason: 'malformed' };
  }

  if (!bindingHolds(claims, args.binding)) {
    return { ok: false, reason: 'binding' };
  }

  return { ok: true, claims };
}

function hmacSha256(secret: string, payload: Buffer): Buffer {
  return createHmac('sha256', Buffer.from(secret, 'utf8')).update(payload).digest();
}

function canonicalClaims(claims: AsyncTaskGrantClaims): AsyncTaskGrantClaims {
  const out = {} as AsyncTaskGrantClaims;
  for (const key of CLAIM_KEYS) {
    const value = claims[key];
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`The grant claim ${key} must be a non-empty string.`);
    }
    out[key] = value;
  }
  return out;
}

function readClaims(value: unknown): AsyncTaskGrantClaims | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const claims = {} as AsyncTaskGrantClaims;
  for (const key of CLAIM_KEYS) {
    const field = record[key];
    if (typeof field !== 'string' || field.length === 0) return undefined;
    claims[key] = field;
  }
  if (!Number.isFinite(Date.parse(claims.issuedAt))) return undefined;
  if (!Number.isFinite(Date.parse(claims.expiresAt))) return undefined;
  return claims;
}

function bindingHolds(
  claims: AsyncTaskGrantClaims,
  binding: AsyncTaskGrantBinding | undefined,
): boolean {
  if (
    typeof binding !== 'object' ||
    binding === null ||
    typeof binding.audience !== 'string' ||
    binding.audience.length === 0 ||
    typeof binding.action !== 'string' ||
    binding.action.length === 0
  ) {
    return false;
  }
  const keys: (keyof AsyncTaskGrantBinding)[] = [
    'taskId',
    'requestedBy',
    'approvedBy',
    'action',
    'audience',
  ];
  return keys.every(
    key => binding[key] === undefined || binding[key] === claims[key],
  );
}

function canonicalJson(value: AsyncTaskGrantClaims): string {
  return `{${CLAIM_KEYS.map(
    key => `${JSON.stringify(key)}:${JSON.stringify(value[key])}`,
  ).join(',')}}`;
}

function base64UrlToBuffer(value: string): Buffer | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    return undefined;
  }
  return Buffer.from(value, 'base64url');
}
