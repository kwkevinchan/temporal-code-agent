import { createCodeAgentWorkflow, type CodeAgentResult } from '@temporal-code-agent/core/workflows';
import { createStatefulSetSandboxProvider } from './statefulSetProvider';

export type { CodeAgentResult };

export const codeAgentWorkflow = createCodeAgentWorkflow(({ discoverSandboxes }) =>
  createStatefulSetSandboxProvider({ discoverSandboxes }),
);
