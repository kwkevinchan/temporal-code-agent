import {
  createCodeAgentWorkflow,
  createDelegationWorkflow,
  userQuotaWorkflow,
  type CodeAgentResult,
  type DelegationFinalResult,
  type UserQuotaState,
} from '@temporal-code-agent/core/workflows';
import { createStatefulSetSandboxProvider } from './statefulSetProvider';

export type { CodeAgentResult, DelegationFinalResult, UserQuotaState };
export { userQuotaWorkflow };

export const codeAgentWorkflow = createCodeAgentWorkflow(({ discoverSandboxes }) =>
  createStatefulSetSandboxProvider({ discoverSandboxes }),
);

export const delegationWorkflow = createDelegationWorkflow(({ discoverSandboxes }) =>
  createStatefulSetSandboxProvider({ discoverSandboxes }),
);
