export type WaitLog = {
  info: (message: string, attrs?: Record<string, unknown>) => void;
  warn: (message: string, attrs?: Record<string, unknown>) => void;
};

/** Search attributes a run sets while it waits. An empty list removes the attribute. */
export type WaitSearchAttributes = {
  ApprovalPending?: boolean[];
  ApprovalGroups?: string[];
  ReauthPending?: boolean[];
};

/** Names a workflow message. Temporal's own message definitions have the same shape. */
export type MessageDefinition = { type: 'update' | 'query'; name: string };

/**
 * Temporal primitives the wait loop needs. Injected so workflow tests can fake
 * updates (including validators), queries, timers, and search attributes without a test server.
 */
export type WaitRuntime = {
  patched: (id: string) => boolean;
  upsertSearchAttributes: (attrs: WaitSearchAttributes) => void;
  setHandler: (
    def: MessageDefinition,
    handler: (...args: unknown[]) => unknown,
    options?: { validator?: (...args: unknown[]) => void },
  ) => void;
  condition: (fn: () => boolean, timeout?: number) => Promise<boolean>;
  sleep: (duration: number) => Promise<void>;
  log: WaitLog;
  /** Clock for the wait loop. Workflows use Temporal's `Date.now` when omitted. */
  now?: () => number;
};
