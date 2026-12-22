import type { AddStepResult, DelegationStep, UserQuotaWorkflowInput } from '../../domain/delegation/types';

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
export type MessageDefinition = { type: 'update' | 'query' | 'signal'; name: string };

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

type SetMessageHandler = <Args extends unknown[]>(
  def: MessageDefinition,
  handler: (...args: Args) => unknown,
  options?: { validator?: (...args: Args) => void },
) => void;

/** Work that can be cancelled without cancelling the whole workflow. */
export type CancelScope = {
  run<T>(fn: () => Promise<T>): Promise<T>;
  cancel(): void;
  /** The cancellation error, once this scope or a scope around it was cancelled. */
  readonly cancelledBy?: unknown;
};

/** Temporal primitives the delegation workflow needs. */
export type DelegationRuntime = {
  patched: (id: string) => boolean;
  setHandler: SetMessageHandler;
  condition: (fn: () => boolean, timeoutMs?: number) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: WaitLog;
  createScope: () => CancelScope;
  nonCancellable: <T>(fn: () => Promise<T>) => Promise<T>;
  isCancellation: (error: unknown) => boolean;
};

/** Temporal primitives and timing settings of the per-user quota workflow. */
export type UserQuotaRuntime = {
  setHandler: SetMessageHandler;
  condition: (fn: () => boolean, timeoutMs?: number) => Promise<boolean>;
  signalGranted: (delegationWorkflowId: string, grantedAt: number) => Promise<void>;
  checkWorkflowRunning?: (delegationWorkflowId: string) => Promise<boolean>;
  /** Whether a failed grant signal means that the waiter no longer exists. */
  isTargetNotFound?: (error: unknown) => boolean;
  allHandlersFinished: () => boolean;
  continueAsNew: (input: UserQuotaWorkflowInput) => Promise<never>;
  now: () => number;
  log: WaitLog;
  idleExitMs?: number;
  livenessCheckIntervalMs?: number;
  continueAsNewThreshold?: number;
};

type QuotaSlotRef = { quotaWorkflowId: string; delegationWorkflowId: string };

/** Messages the orchestrator sends to quota and delegation workflows. */
export type QuotaWorkflowClient = {
  signalWithStartRequest(
    args: QuotaSlotRef & { owner: string; maxConcurrent: number; taskQueue: string },
  ): Promise<void>;
  signalRelease(args: QuotaSlotRef): Promise<void>;
  signalCancel(args: QuotaSlotRef): Promise<void>;
  isWorkflowRunning?(workflowId: string): Promise<boolean>;
  executeAddStep?(args: { workflowId: string; step: DelegationStep; addedBy?: string }): Promise<AddStepResult>;
};
