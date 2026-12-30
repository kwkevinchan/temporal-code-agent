import { createHmac } from 'node:crypto';

export const MIN_SANDBOX_SECRET_CHARS = 32;

/** Reads SANDBOX_AUTH_SECRET, the key that only the orchestrator and the token init step hold. */
export function parseSandboxAuthSecret(raw: string | undefined): string {
  if (!raw || raw.length < MIN_SANDBOX_SECRET_CHARS) {
    throw new Error(`SANDBOX_AUTH_SECRET must be set to at least ${MIN_SANDBOX_SECRET_CHARS} characters`);
  }
  return raw;
}

/** The token of one sandbox shard. It opens the task routes of that shard only. */
export function sandboxToken(secret: string, shard: number): string {
  return createHmac('sha256', parseSandboxAuthSecret(secret)).update(`sandbox\n${shard}`).digest('hex');
}
