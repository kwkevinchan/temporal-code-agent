import type { OrchestratorStores, SweepExpiredResult } from './ports';
import { DEFAULT_TOMBSTONE_TTL_MS } from '../workspace/rules';

type SweepableStores = Omit<OrchestratorStores, 'kind' | 'patches' | 'sweepExpired' | 'close'> & {
  patches: { remove(id: string): Promise<void> };
};

/**
 * Deletes expired rows from every store and returns the counts. Workspaces go
 * first because an expired workspace orphans its snapshot blob.
 */
export async function sweepStores(
  stores: SweepableStores,
  sweepPatches: (nowMs: number) => Promise<number>,
  nowMs: number,
): Promise<SweepExpiredResult> {
  const workspaces = await stores.workspaces.sweepWorkspaces(DEFAULT_TOMBSTONE_TTL_MS, nowMs);
  await Promise.all(workspaces.expiredSnapshotIds.map(id => stores.patches.remove(id).catch(() => {})));
  const count = async (store: { sweepExpired?(nowMs: number): Promise<number> }) =>
    (await store.sweepExpired?.(nowMs)) ?? 0;
  const [runKeys, patches, jtis, mcpRuns, mcpCalls, runs, repoGrants, bundleDownloads] = await Promise.all([
    count(stores.runKeys),
    sweepPatches(nowMs),
    count(stores.jtis),
    count(stores.mcpRuns),
    count(stores.mcpCalls),
    count(stores.runs),
    count(stores.repoGrants),
    count(stores.bundleDownloads),
  ]);
  return {
    runKeys,
    patches,
    jtis,
    mcpRuns,
    mcpCalls,
    runs,
    repoGrants,
    bundleDownloads,
    workspaces: workspaces.expired + workspaces.purgedTombstones,
  };
}
