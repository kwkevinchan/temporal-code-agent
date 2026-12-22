import { DEFAULT_WAIT_TICK_MS, type WorkspaceActivityLease } from '../../domain/shared/constants';

const WAIT_LEASE_TTL_MS = 25 * 60_000;

/**
 * Lease TTL while a workflow waits for a person: 25 minutes, or the normal TTL
 * when that is longer, but never past the end of the wait plus one normal TTL.
 */
export function waitLeaseTtlMs(leaseTtlMs: number, waitWindowMs: number): number {
  return Math.min(Math.max(leaseTtlMs, WAIT_LEASE_TTL_MS), waitWindowMs + leaseTtlMs);
}

/**
 * Renewal interval for a waiting lease. It stays below half of the TTL, so the
 * lease survives one failed renewal.
 */
export function waitLeaseRenewMs(waitTtlMs: number, heartbeatMs: number): number {
  return Math.max(heartbeatMs, Math.min(DEFAULT_WAIT_TICK_MS, Math.floor((waitTtlMs * 2) / 5)));
}

/** What sandbox activities need to renew the lease themselves. Undefined when a part is missing. */
export function activityLeaseFor(
  held: { heartbeatUrl?: string; leaseId?: string; leaseHeartbeatMs: number },
  runKey: string | undefined,
): WorkspaceActivityLease | undefined {
  const { heartbeatUrl, leaseId, leaseHeartbeatMs } = held;
  if (!heartbeatUrl || !leaseId || !runKey) return undefined;
  return { heartbeatUrl, leaseId, runKey, intervalMs: leaseHeartbeatMs };
}
