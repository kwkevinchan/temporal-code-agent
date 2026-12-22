import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ApplicationFailure } from '@temporalio/activity';
import type { JtiStore } from '../../domain/ledger/ports';
import { isRecord } from '../../domain/shared/record';
import type { VerifiedGrant, VerifyGrantInput } from '../../usecases/ports/grantVerifier';

export const INTERNAL_CHILD_GRANT_PREFIX = 'internal-child-v1.';
const INTERNAL_CHILD_GRANT_TTL_SECONDS = 300;

export type InternalChildGrantClaims = {
  jti: string;
  parentRunId: string;
  workflowId: string;
  requestedBy: string;
  approvedBy: string;
  exp: number;
};

/** A single-use grant that lets one child workflow start for the same owner. */
export function mintInternalChildGrant(
  secret: Buffer,
  args: {
    parentRunId: string;
    childWorkflowId: string;
    owner: string;
    approvedBy?: string;
    nowMs?: number;
  },
): string {
  const { parentRunId, childWorkflowId, owner, approvedBy, nowMs = Date.now() } = args;
  const claims: InternalChildGrantClaims = {
    jti: `child-${randomBytes(16).toString('hex')}`,
    parentRunId,
    workflowId: childWorkflowId,
    requestedBy: owner,
    approvedBy: approvedBy?.trim() || owner,
    exp: Math.floor(nowMs / 1000) + INTERNAL_CHILD_GRANT_TTL_SECONDS,
  };
  const encoded = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  return `${INTERNAL_CHILD_GRANT_PREFIX}${encoded}.${sign(secret, encoded).toString('base64url')}`;
}

export async function verifyInternalChildGrant(
  secret: Buffer,
  { grant = '', runId, workflowId }: VerifyGrantInput,
  options: { jtiStore: JtiStore; now?: () => number },
): Promise<VerifiedGrant> {
  if (!grant.startsWith(INTERNAL_CHILD_GRANT_PREFIX)) throw invalidGrant('invalid internal child prefix');
  const claims = readClaims(secret, grant.slice(INTERNAL_CHILD_GRANT_PREFIX.length));
  if (claims.workflowId !== workflowId) throw invalidGrant('child workflowId mismatch');
  const expiresAtMs = claims.exp * 1000;
  if (expiresAtMs <= (options.now?.() ?? Date.now())) throw invalidGrant('internal child grant expired');
  const accepted = await options.jtiStore.consume(claims.jti, expiresAtMs, `${workflowId}/${runId}`);
  if (!accepted) throw invalidGrant('replay');
  return {
    verified: true,
    jti: claims.jti,
    requestedBy: claims.requestedBy,
    approvedBy: claims.approvedBy || claims.requestedBy,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

function sign(secret: Buffer, encoded: string): Buffer {
  return createHmac('sha256', secret).update(encoded).digest();
}

function invalidGrant(reason: string): ApplicationFailure {
  return ApplicationFailure.nonRetryable(`grant: ${reason}`, 'InvalidGrant');
}

function readClaims(secret: Buffer, signed: string): InternalChildGrantClaims {
  const dot = signed.indexOf('.');
  if (dot <= 0 || dot === signed.length - 1) throw invalidGrant('malformed internal child grant');
  const encoded = signed.slice(0, dot);
  const expected = sign(secret, encoded);
  const actual = Buffer.from(signed.slice(dot + 1), 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw invalidGrant('invalid internal child signature');
  }
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw invalidGrant('invalid internal child payload');
  }
  if (!hasRequiredClaims(claims)) throw invalidGrant('incomplete internal child claims');
  return claims;
}

function hasRequiredClaims(claims: unknown): claims is InternalChildGrantClaims {
  if (!isRecord(claims)) return false;
  const { exp, jti, requestedBy, workflowId } = claims;
  const texts = [jti, requestedBy, workflowId];
  return texts.every(text => typeof text === 'string' && text !== '') && Number.isFinite(exp);
}
