import { CancellationScope, proxyActivities, workflowInfo } from '@temporalio/workflow';
import { ORCHESTRATOR_QUEUE } from './config';
import type { CodeAgentResult } from './coderResult';
import { runCodeAgentWorkflow } from './codeAgent';
import type { OrchestratorActivities } from './orchestrator/activities';
import type { SandboxProvider } from './sandbox/provider';

export type { CodeAgentResult };

export type SandboxProviderFactory = (deps: {
  discoverSandboxes: () => Promise<string[]>;
}) => SandboxProvider;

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

  return async function codeAgentWorkflow(...args: unknown[]): Promise<CodeAgentResult> {
    return runCodeAgentWorkflow(args, {
      orchestrator,
      git,
      sandboxProvider: createProvider({
        discoverSandboxes: () => orchestrator.discoverSandboxes(),
      }),
      workflowInfo,
      nonCancellable: fn => CancellationScope.nonCancellable(fn),
    });
  };
}
