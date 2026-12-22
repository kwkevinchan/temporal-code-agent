import type { CodeAgentResult } from '../../domain/shared/coderResult';
import { runCodeAgent } from '../../usecases/code-agent/runCodeAgent';
import type { CodeAgentWorkflowDeps } from '../../usecases/code-agent/runState';
import { toTemporalFailure } from './workflowBindings';

export type { CodeAgentWorkflowDeps };
export {
  ASK_HUMAN_WAIT_PATCH,
  REPO_ACCESS_PATCH,
  REPO_MEMORY_PATCH,
  TOKEN_EXCHANGE_PATCH,
  WRITE_APPROVAL_PATCH,
} from '../../usecases/code-agent/runCodeAgent';
export { MAX_SANDBOX_RETRIES } from '../../usecases/code-agent/runState';

/**
 * Kept out of the workflows entrypoint so the Temporal worker only registers
 * `codeAgentWorkflow` as a workflow type.
 */
export async function runCodeAgentWorkflow(args: unknown[], deps: CodeAgentWorkflowDeps): Promise<CodeAgentResult> {
  try {
    return await runCodeAgent(args, deps);
  } catch (error) {
    throw toTemporalFailure(error);
  }
}
