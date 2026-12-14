import type { McpRunStore } from '../store/types';

/**
 * How a run was started, which decides whether it carries a user identity.
 * - `user`: the user started the task directly.
 * - `model`: the model dispatched it in a conversation and it was confirmed.
 * - `automatic`: everything else (CI or review triggers, schedules, runs
 *   without a user ticket). No user identity, so upstreams whose auth acts as
 *   the initiator are not available.
 *
 * `user` and `model` come only from the encrypted ticket's protected header,
 * which a later change adds. A run without a ticket is always `automatic`.
 * Whether the grant was verified is separate: it decides the initiator and the
 * upstream access list, not the trigger.
 */
export type RunTrigger = 'user' | 'model' | 'automatic';

/** What the trigger is derived from. The ticket fields are filled in once tickets exist. */
export type TriggerSource = {
  /** Trigger from the verified ticket's protected header, when the run has one. */
  ticketTrigger?: 'user' | 'model';
};

/** The single place the run trigger is computed. Without a ticket the run is automatic. */
export function resolveTrigger(source: TriggerSource = {}): RunTrigger {
  return source.ticketTrigger ?? 'automatic';
}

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

/** Interim adapter over `McpRunStore`. No run has a ticket yet, so every trigger is `automatic`. */
export function runContextFromStore(store: McpRunStore): RunContextSource {
  return {
    async get(runId) {
      const record = await store.find(runId);
      if (!record) return undefined;
      return {
        initiator: record.verified ? record.initiator : null,
        verified: record.verified,
        trigger: resolveTrigger(),
        upstreams: record.upstreams,
      };
    },
  };
}
