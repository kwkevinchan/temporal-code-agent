import {
  CancellationScope,
  condition,
  log,
  patched,
  proxyActivities,
  setHandler,
  sleep,
  upsertSearchAttributes,
  workflowInfo,
} from '@temporalio/workflow';
import { ORCHESTRATOR_QUEUE } from './config';
import type { CodeAgentResult } from './coderResult';
import { runCodeAgentWorkflow } from './codeAgent';
import type { OrchestratorActivities } from './orchestrator/activities';
import type { SandboxProvider } from './sandbox/provider';
import type { WaitRuntime } from './wait';

export type { CodeAgentResult };
export { humanAnswer, pendingQuestion, pendingReauth, reauth, stopRun } from './wait';

export type SandboxProviderFactory = (deps: {
  discoverSandboxes: () => Promise<string[]>;
}) => SandboxProvider;

const waitRuntime: WaitRuntime = {
  patched,
  upsertSearchAttributes,
  setHandler: setHandler as WaitRuntime['setHandler'],
  condition: async (fn, timeout) => {
    if (timeout === undefined) {
      await condition(fn);
      return true;
    }
    return condition(fn, timeout);
  },
  sleep: ms => sleep(ms),
  sleepUntil: (fn, timeout) => condition(fn, timeout),
  log,
};

/**
 * Creates a Temporal workflow function wired to the orchestrator activities
 * and the supplied `SandboxProvider` factory.
 */
export function createCodeAgentWorkflow(createProvider: SandboxProviderFactory) {
  const orchestrator = proxyActivities<OrchestratorActivities>({
    taskQueue: ORCHESTRATOR_QUEUE,
    startToCloseTimeout: '30 seconds',
    retry: { maximumAttempts: 3 },
  });

  const git = proxyActivities<OrchestratorActivities>({
    taskQueue: ORCHESTRATOR_QUEUE,
    startToCloseTimeout: '5 minutes',
    retry: { maximumAttempts: 2 },
  });

  const repoMemory = proxyActivities<Pick<OrchestratorActivities, 'proposeRepoMemory'>>({
    taskQueue: ORCHESTRATOR_QUEUE,
    startToCloseTimeout: '3 minutes',
    retry: { maximumAttempts: 2 },
  });

  return async function codeAgentWorkflow(...args: unknown[]): Promise<CodeAgentResult> {
    return runCodeAgentWorkflow(args, {
      orchestrator,
      git: {
        pushAndOpenPR: git.pushAndOpenPR,
        countAgentRevisions: git.countAgentRevisions,
        branchLinks: git.branchLinks,
        proposeRepoMemory: repoMemory.proposeRepoMemory,
      },
      sandboxProvider: createProvider({
        discoverSandboxes: () => orchestrator.discoverSandboxes(),
      }),
      workflowInfo,
      nonCancellable: fn => CancellationScope.nonCancellable(fn),
      runtime: waitRuntime,
    });
  };
}
