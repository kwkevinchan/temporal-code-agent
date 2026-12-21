import {
  ActivityCancellationType,
  proxyActivities,
  type ActivityOptions,
} from '@temporalio/workflow';
import {
  sandboxQueue,
  type AgentResult,
  type SnapshotWorkspaceResult,
  type VerifyResult,
} from '@temporal-code-agent/core/config';
import type * as SandboxActivities from './activities';
import {
  isSandboxUnavailableError,
  type SandboxCreateInput,
  type SandboxExecInput,
  type SandboxHandle,
  type SandboxProvider,
  type SandboxSnapshotInput,
  type SandboxVerifyInput,
} from '@temporal-code-agent/core/provider';

export type DiscoverSandboxesFn = () => Promise<string[]>;

function sandboxProxies(queue: string) {
  const proxy = (
    options: Pick<
      ActivityOptions,
      'startToCloseTimeout' | 'heartbeatTimeout' | 'retry' | 'cancellationType'
    >,
  ) =>
    proxyActivities<typeof SandboxActivities>({
      taskQueue: queue,
      scheduleToStartTimeout: '1 minute',
      ...options,
    });
  return {
    prepare: proxy({
      startToCloseTimeout: '10 minutes',
      retry: { maximumAttempts: 3 },
    }),
    agent: proxy({
      // Long: same-workspaceKey tasks wait for the flock inside this timeout.
      // WAIT_CANCELLATION_COMPLETED ensures child workflow cancellation waits
      // for OpenCode process cleanup and flock release before continuing.
      startToCloseTimeout: '45 minutes',
      heartbeatTimeout: '2 minutes',
      cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
      retry: { maximumAttempts: 1 },
    }),
    verify: proxy({
      // Covers waiting for the workspace flock behind another coder run plus running verify.
      startToCloseTimeout: '60 minutes',
      heartbeatTimeout: '2 minutes',
      cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
      retry: { maximumAttempts: 1 },
    }),
    snapshot: proxy({
      startToCloseTimeout: '5 minutes',
      heartbeatTimeout: '2 minutes',
      retry: { maximumAttempts: 1 },
    }),
    cleanup: proxy({
      startToCloseTimeout: '1 minute',
      retry: { maximumAttempts: 1 },
    }),
  };
}

export type StatefulSetSandboxProviderOptions = {
  /** Activity that discovers live sandbox task queues (`agent-sandbox-<N>`). */
  discoverSandboxes: DiscoverSandboxesFn;
  /** Optional proxy factory override for unit testing failover without a Temporal runtime. */
  activitiesForQueue?: (queue: string) => {
    prepare: Pick<typeof SandboxActivities, 'prepareWorkspace'>;
    agent: Pick<typeof SandboxActivities, 'runAgent'>;
    verify?: Pick<typeof SandboxActivities, 'verifyWorkspace'>;
    snapshot?: Pick<typeof SandboxActivities, 'snapshotWorkspace'>;
    cleanup?: Pick<typeof SandboxActivities, 'cleanupWorkspace'>;
  };
};

/**
 * StatefulSet `SandboxProvider` with dynamic sandbox discovery and rendezvous
 * hashing. Discovery runs through an orchestrator activity so the live shard
 * list is recorded in workflow history for deterministic replay. Failed shards
 * are remembered for this workflow run so retries fail over to surviving pods.
 */
export function createStatefulSetSandboxProvider(
  options: StatefulSetSandboxProviderOptions,
): SandboxProvider {
  const activitiesForQueue = options.activitiesForQueue ?? sandboxProxies;
  const failedQueues = new Set<string>();
  const queueByHandle = new Map<string, string>();

  // One place remembers a shard that died so the next attempt in this run fails over.
  async function invoke<T>(queue: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (isSandboxUnavailableError(error)) {
        failedQueues.add(queue);
      }
      throw error;
    }
  }

  function queueFor(handle: SandboxHandle): string {
    const queue = queueByHandle.get(handle.id) ?? handle.sandboxQueue;
    if (!queue) {
      throw new Error(`unknown sandbox handle: ${handle.id}`);
    }
    return queue;
  }

  return {
    async create(input: SandboxCreateInput): Promise<SandboxHandle> {
      const discovered = await options.discoverSandboxes();
      const candidates = discovered.filter(q => !failedQueues.has(q));
      const pool = candidates.length > 0 ? candidates : discovered;
      const queue = sandboxQueue(input.workspaceKey, pool);
      const prepared = await invoke(queue, () => activitiesForQueue(queue).prepare.prepareWorkspace(input));
      const handle: SandboxHandle = {
        id: `${queue}/${input.workspaceKey}/${input.taskId}`,
        path: prepared.path,
        sha: prepared.sha,
        sandboxQueue: queue,
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(prepared.opencodeSessionId ? { opencodeSessionId: prepared.opencodeSessionId } : {}),
      };
      queueByHandle.set(handle.id, queue);
      return handle;
    },

    async exec(handle: SandboxHandle, input: SandboxExecInput): Promise<AgentResult> {
      const queue = queueFor(handle);
      return invoke(queue, () =>
        activitiesForQueue(queue).agent.runAgent({
          ...input,
          path: handle.path,
        }),
      );
    },

    async verify(handle: SandboxHandle, input: SandboxVerifyInput): Promise<VerifyResult> {
      const queue = queueFor(handle);
      const verifyProxy = activitiesForQueue(queue).verify;
      if (!verifyProxy) {
        throw new Error(`verify activity not configured for queue: ${queue}`);
      }
      return invoke(queue, () =>
        verifyProxy.verifyWorkspace({
          ...input,
          path: handle.path,
        }),
      );
    },

    async snapshot(handle: SandboxHandle, input: SandboxSnapshotInput): Promise<SnapshotWorkspaceResult> {
      const queue = queueFor(handle);
      const snapshotProxy = activitiesForQueue(queue).snapshot;
      if (!snapshotProxy) {
        throw new Error(`snapshot activity not configured for queue: ${queue}`);
      }
      return invoke(queue, () =>
        snapshotProxy.snapshotWorkspace({
          ...input,
          path: handle.path,
        }),
      );
    },

    async kill(handle: SandboxHandle): Promise<void> {
      const queue = queueByHandle.get(handle.id) ?? handle.sandboxQueue;
      queueByHandle.delete(handle.id);
      if (queue && !failedQueues.has(queue)) {
        const cleanupProxy = activitiesForQueue(queue).cleanup;
        if (cleanupProxy) {
          await cleanupProxy.cleanupWorkspace({ path: handle.path }).catch(() => {});
        }
      }
    },
  };
}
