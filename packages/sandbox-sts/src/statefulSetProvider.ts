import { proxyActivities } from '@temporalio/workflow';
import { sandboxQueue, type AgentResult, type VerifyResult } from '@temporal-code-agent/core/config';
import type * as SandboxActivities from './activities';
import {
  isSandboxUnavailableError,
  type SandboxCreateInput,
  type SandboxExecInput,
  type SandboxHandle,
  type SandboxProvider,
  type SandboxVerifyInput,
} from '@temporal-code-agent/core/provider';

export type DiscoverSandboxesFn = () => Promise<string[]>;

function sandboxProxies(queue: string) {
  return {
    prepare: proxyActivities<typeof SandboxActivities>({
      taskQueue: queue,
      scheduleToStartTimeout: '1 minute',
      startToCloseTimeout: '10 minutes',
      retry: { maximumAttempts: 3 },
    }),
    agent: proxyActivities<typeof SandboxActivities>({
      taskQueue: queue,
      scheduleToStartTimeout: '1 minute',
      // Long: same-workspaceKey tasks wait for the flock inside this timeout.
      startToCloseTimeout: '45 minutes',
      heartbeatTimeout: '2 minutes',
      retry: { maximumAttempts: 1 },
    }),
    verify: proxyActivities<typeof SandboxActivities>({
      taskQueue: queue,
      scheduleToStartTimeout: '1 minute',
      // Covers waiting for the workspace flock behind another coder run plus running verify.
      startToCloseTimeout: '60 minutes',
      heartbeatTimeout: '2 minutes',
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

  return {
    async create(input: SandboxCreateInput): Promise<SandboxHandle> {
      const discovered = await options.discoverSandboxes();
      const candidates = discovered.filter(q => !failedQueues.has(q));
      const pool = candidates.length > 0 ? candidates : discovered;
      const queue = sandboxQueue(input.workspaceKey, pool);
      try {
        const prepared = await activitiesForQueue(queue).prepare.prepareWorkspace(input);
        const handle: SandboxHandle = {
          id: `${queue}/${input.workspaceKey}/${input.taskId}`,
          path: prepared.path,
          sha: prepared.sha,
        };
        queueByHandle.set(handle.id, queue);
        return handle;
      } catch (error) {
        if (isSandboxUnavailableError(error)) {
          failedQueues.add(queue);
        }
        throw error;
      }
    },

    async exec(handle: SandboxHandle, input: SandboxExecInput): Promise<AgentResult> {
      const queue = queueByHandle.get(handle.id);
      if (!queue) {
        throw new Error(`unknown sandbox handle: ${handle.id}`);
      }
      try {
        return await activitiesForQueue(queue).agent.runAgent({
          ...input,
          path: handle.path,
        });
      } catch (error) {
        if (isSandboxUnavailableError(error)) {
          failedQueues.add(queue);
        }
        throw error;
      }
    },

    async verify(handle: SandboxHandle, input: SandboxVerifyInput): Promise<VerifyResult> {
      const queue = queueByHandle.get(handle.id);
      if (!queue) {
        throw new Error(`unknown sandbox handle: ${handle.id}`);
      }
      const verifyProxy = activitiesForQueue(queue).verify;
      if (!verifyProxy) {
        throw new Error(`verify activity not configured for queue: ${queue}`);
      }
      try {
        return await verifyProxy.verifyWorkspace({
          ...input,
          path: handle.path,
        });
      } catch (error) {
        if (isSandboxUnavailableError(error)) {
          failedQueues.add(queue);
        }
        throw error;
      }
    },

    async kill(handle: SandboxHandle): Promise<void> {
      queueByHandle.delete(handle.id);
    },
  };
}
