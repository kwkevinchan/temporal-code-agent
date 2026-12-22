import type { McpRunStore, RunStore, RunTrigger } from '../../domain/ledger/ports';

/** What the trigger is derived from. */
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
 * Backed by `orchestrator_runs`. Rows written before that table existed may
 * still sit in `orchestrator_mcp_runs`; pass that store as `fallback` so those
 * runs keep working. Do not drop the old table.
 */
export function runContextFromStore(store: RunStore, fallback?: McpRunStore) {
  return {
    async get(runId: string): Promise<RunContext | undefined> {
      const record = await store.find(runId);
      const row = record ?? (await fallback?.find(runId));
      if (!row) return undefined;
      return {
        initiator: row.verified ? row.initiator : null,
        verified: row.verified,
        trigger: record?.trigger ?? resolveTrigger(),
        upstreams: row.upstreams,
      };
    },
  };
}

export type RunContextSource = ReturnType<typeof runContextFromStore>;
