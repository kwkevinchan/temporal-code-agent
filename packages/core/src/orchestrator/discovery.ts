import { resolve4, reverse } from 'node:dns/promises';
import { SANDBOX_QUEUE_PREFIX } from '../config';

const TASK_QUEUE_TYPE_ACTIVITY = 2;
const DEFAULT_MAX_SHARDS = 32;
const DEFAULT_MIN_PROBE = 4;
const DEFAULT_EMPTY_GAP = 4;
const DEFAULT_POLLER_FRESHNESS_MS = 120_000;

export type PollerInfoLike = {
  lastAccessTime?: { seconds?: number | string | { toNumber?: () => number } | null } | null;
};

export type DescribeTaskQueueFn = (request: {
  namespace: string;
  taskQueue: { name: string };
  taskQueueType: number;
}) => Promise<{ pollers?: PollerInfoLike[] | null }>;

export type DnsResolver = {
  resolve4: (hostname: string) => Promise<string[]>;
  reverse: (ip: string) => Promise<string[]>;
};

export type SandboxDiscoveryOptions = {
  describeTaskQueue?: DescribeTaskQueueFn;
  namespace?: string;
  dnsHost?: string;
  dns?: DnsResolver;
  maxShards?: number;
  minProbe?: number;
  emptyGap?: number;
  pollerFreshnessMs?: number;
  now?: () => number;
};

function pollerTimestampMs(poller: PollerInfoLike): number | undefined {
  const secs = poller.lastAccessTime?.seconds;
  if (secs === undefined || secs === null) return undefined;
  if (typeof secs === 'number') return secs * 1000;
  if (typeof secs === 'string') {
    const parsed = Number(secs);
    return Number.isFinite(parsed) ? parsed * 1000 : undefined;
  }
  if (typeof secs === 'object' && typeof secs.toNumber === 'function') {
    return secs.toNumber() * 1000;
  }
  return undefined;
}

function hasFreshPoller(
  pollers: PollerInfoLike[] | null | undefined,
  nowMs: number,
  freshnessMs: number,
): boolean {
  if (!pollers || pollers.length === 0) return false;
  return pollers.some(poller => {
    const ts = pollerTimestampMs(poller);
    // Treat pollers without lastAccessTime as active so minimal test doubles work cleanly.
    if (ts === undefined) return true;
    return nowMs - ts <= freshnessMs;
  });
}

async function discoverViaTemporal(options: SandboxDiscoveryOptions): Promise<string[]> {
  if (!options.describeTaskQueue) return [];
  const namespace = options.namespace ?? process.env.TEMPORAL_NAMESPACE ?? 'default';
  const maxShards = options.maxShards ?? (Number(process.env.SANDBOX_MAX_SHARDS) || DEFAULT_MAX_SHARDS);
  const minProbe = options.minProbe ?? DEFAULT_MIN_PROBE;
  const emptyGap = options.emptyGap ?? DEFAULT_EMPTY_GAP;
  const freshnessMs = options.pollerFreshnessMs ?? DEFAULT_POLLER_FRESHNESS_MS;
  const nowMs = (options.now ?? Date.now)();

  const alive: string[] = [];
  let consecutiveEmpty = 0;

  for (let shard = 0; shard < maxShards; shard++) {
    const queue = `${SANDBOX_QUEUE_PREFIX}${shard}`;
    const res = await options.describeTaskQueue({
      namespace,
      taskQueue: { name: queue },
      taskQueueType: TASK_QUEUE_TYPE_ACTIVITY,
    });
    if (hasFreshPoller(res.pollers, nowMs, freshnessMs)) {
      alive.push(queue);
      consecutiveEmpty = 0;
    } else {
      consecutiveEmpty += 1;
      if (shard + 1 >= minProbe && consecutiveEmpty >= emptyGap) {
        break;
      }
    }
  }
  return alive;
}

async function discoverViaDns(options: SandboxDiscoveryOptions): Promise<string[]> {
  const host = options.dnsHost ?? process.env.SANDBOX_DNS_HOST ?? 'sandbox';
  if (!host) return [];
  const dns = options.dns ?? { resolve4, reverse };
  let ips: string[];
  try {
    ips = await dns.resolve4(host);
  } catch {
    return [];
  }
  if (ips.length === 0) return [];

  const shardIndices = new Set<number>();
  for (const ip of ips) {
    try {
      const names = await dns.reverse(ip);
      for (const name of names) {
        const match = /^sandbox-(\d+)\./.exec(name);
        if (match) shardIndices.add(Number(match[1]));
      }
    } catch {
      // Ignore reverse lookup misses and fall back below if none matched.
    }
  }

  if (shardIndices.size > 0) {
    return Array.from(shardIndices)
      .sort((a, b) => a - b)
      .map(i => `${SANDBOX_QUEUE_PREFIX}${i}`);
  }
  // Non-StatefulSet DNS (e.g. Docker Compose): map N resolved addresses to 0..N-1.
  return Array.from({ length: ips.length }, (_, i) => `${SANDBOX_QUEUE_PREFIX}${i}`);
}

/**
 * Discovers live sandbox task queues (`agent-sandbox-<N>`).
 * Tries Temporal DescribeTaskQueue first, falls back to the sandbox headless
 * Service DNS if Temporal reports none or errors, and throws if none are alive.
 */
export async function discoverLiveSandboxes(options: SandboxDiscoveryOptions = {}): Promise<string[]> {
  let temporalError: string | undefined;
  try {
    const fromTemporal = await discoverViaTemporal(options);
    if (fromTemporal.length > 0) return fromTemporal;
  } catch (error) {
    temporalError = (error as Error).message;
  }

  const fromDns = await discoverViaDns(options);
  if (fromDns.length > 0) return fromDns;

  const dnsHost = options.dnsHost ?? process.env.SANDBOX_DNS_HOST ?? 'sandbox';
  const extra = temporalError ? ` (Temporal DescribeTaskQueue error: ${temporalError})` : '';
  throw new Error(
    `No live sandbox workers found via Temporal DescribeTaskQueue or DNS "${dnsHost || '(disabled)'}"${extra}`,
  );
}
