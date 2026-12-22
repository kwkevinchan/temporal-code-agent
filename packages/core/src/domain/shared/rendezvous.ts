function hashScore(key: string, candidate: string): number {
  let h = 0x811c9dc5; // FNV-1a 32-bit
  const combined = `${key}\0${candidate}`;
  for (let i = 0; i < combined.length; i++) {
    h ^= combined.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  // MurmurHash3 fmix32 finalizer for strong avalanche across similar shard names.
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * Rendezvous (HRW) hashing: selects the live sandbox queue with the highest
 * deterministic weight for `workspaceKey`. Adding or removing a sandbox only
 * remaps keys that land on that sandbox.
 */
export function sandboxQueue(workspaceKey: string, sandboxes: readonly string[]): string {
  const unique = Array.from(new Set(sandboxes)).filter(Boolean);
  if (unique.length === 0) {
    throw new Error('No live sandboxes available to select from');
  }
  let best = unique[0];
  let bestScore = hashScore(workspaceKey, best);
  for (let i = 1; i < unique.length; i++) {
    const candidate = unique[i];
    const score = hashScore(workspaceKey, candidate);
    if (score > bestScore || (score === bestScore && candidate < best)) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}
