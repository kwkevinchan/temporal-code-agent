import type { McpRunStore } from '../store/types';

/**
 * How a run was started. `model`: a verified ai-chat run (the model asked to
 * dispatch it and the session owner confirmed). `automatic`: everything else
 * (unverified runs, CI or review triggers). Automatic runs have no user
 * identity, so upstreams whose auth acts as the initiator are not available to
 * them. A `user` trigger is reserved for an explicit start entry point that
 * does not exist yet.
 */
export type RunTrigger = 'model' | 'automatic';

export type RunContext = {
  /** `requestedBy` of a verified grant; null for any run without one. */
  initiator: string | null;
  verified: boolean;
  trigger: RunTrigger;
  upstreams: readonly string[];
};

/**
 * The only view the gateway has of run-level state.
 *
 * Interim: backed by the `orchestrator_mcp_runs` table until the shared run
 * table (planned with the human-wait flow) replaces it. Swapping the backing
 * store only needs a new `RunContextSource`; the gateway does not change.
 */
export interface RunContextSource {
  get(runId: string): Promise<RunContext | undefined>;
}

export function triggerFor(verified: boolean): RunTrigger {
  return verified ? 'model' : 'automatic';
}

/** Interim adapter over `McpRunStore`. The trigger is derived from `verified`. */
export function runContextFromStore(store: McpRunStore): RunContextSource {
  return {
    async get(runId) {
      const record = await store.find(runId);
      if (!record) return undefined;
      return {
        initiator: record.verified ? record.initiator : null,
        verified: record.verified,
        trigger: triggerFor(record.verified),
        upstreams: record.upstreams,
      };
    },
  };
}
