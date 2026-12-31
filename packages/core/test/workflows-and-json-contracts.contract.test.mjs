import Ajv from 'ajv';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ASK_HUMAN_WAIT_PATCH,
  REPO_ACCESS_PATCH,
  REPO_MEMORY_PATCH,
  TOKEN_EXCHANGE_PATCH,
  WRITE_APPROVAL_PATCH,
} from '@temporal-code-agent/core/codeAgent';
import {
  ORCHESTRATOR_QUEUE,
  SANDBOX_QUEUE_PREFIX,
  isMemoryBranch,
} from '@temporal-code-agent/core/config';
import {
  resolveContractOperation,
  validateJsonSchema,
} from '@temporal-code-agent/core/contractValidator';
import { quotaWorkflowIdFor } from '@temporal-code-agent/core/delegationTypes';
import {
  addStep,
  appendMessage,
  approveStep,
  cancelQuotaRequest,
  delegationStatus,
  humanAnswer,
  pendingQuestion,
  pendingReauth,
  quotaSlotGranted,
  quotaState,
  reauth,
  releaseQuotaSlot,
  requestQuotaSlot,
  stopDelegation,
  stopRun,
} from '@temporal-code-agent/core/workflows';
import { readInput } from './contractHarness.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const contractsDir = join(here, '..', '..', '..', 'contracts');

function loadContract(filename) {
  return JSON.parse(readFileSync(join(contractsDir, filename), 'utf8'));
}

// The optional counts that a result carries when the model server reports them.
const TOKEN_DETAIL = { inputTokens: 300, outputTokens: 120, cachedInputTokens: 200, cacheWriteTokens: 0 };

test('code-agent.contract.json v1.0.0 validates execute inputs and outputs', () => {
  const contract = loadContract('code-agent.contract.json');
  assert.equal(contract.version, '1.0.0');

  const op = resolveContractOperation(contract, 'execute');
  assert.ok(op, 'execute operation must exist');

  const validInput = {
    role: 'coder',
    workspaceKey: 'demo-workspace-1',
    repo: 'org/repo',
    baseBranch: 'main',
    spec: 'Add a unit test',
    verifyCommands: ['npm test'],
    maxVerifyAttempts: 3,
    targetBranch: 'code-agent/task-1',
    maxRevisions: 2,
    approvers: ['group:default/reviewers'],
    humanAnswerTimeoutHours: 12,
  };
  assert.deepEqual(validateJsonSchema(op.inputSchema, validInput), { valid: true });

  const invalidInputResult = validateJsonSchema(op.inputSchema, {
    role: 'invalid-role',
    workspaceKey: 'BAD_KEY',
    spec: '',
    extraField: true,
  });
  assert.equal(invalidInputResult.valid, false);
  assert.ok(invalidInputResult.errors.length > 0);

  const validOutput = {
    summary: 'Completed task',
    artifacts: [{ name: 'pr.md', description: 'Pull request summary' }],
    usedTokens: 420,
    toolCalls: 3,
    workspaceId: 'ws-0123456789abcdef0123456789abcdef',
    sessionId: 'sess-1',
  };
  assert.deepEqual(validateJsonSchema(op.outputSchema, validOutput), { valid: true });
  assert.deepEqual(validateJsonSchema(op.outputSchema, { ...validOutput, ...TOKEN_DETAIL }), { valid: true });

  const invalidOutputResult = validateJsonSchema(op.outputSchema, {
    summary: 'Missing required fields',
    usedTokens: -1,
  });
  assert.equal(invalidOutputResult.valid, false);
  assert.ok(invalidOutputResult.errors.length > 0);
});

test('code-agent.contract.json requires a repository unless the workspace is scratch', () => {
  const { inputSchema } = resolveContractOperation(loadContract('code-agent.contract.json'), 'execute');
  const accepts = new Ajv({ allErrors: true }).compile(inputSchema);
  const base = { role: 'coder', workspaceKey: 'demo', spec: 'Add a unit test' };
  const cases = [
    [{ ...base, repo: 'org/repo', baseBranch: 'main' }, true],
    [{ ...base, workspace: { scratch: true } }, true],
    [base, false],
    [{ ...base, repo: 'org/repo' }, false],
    [{ ...base, workspace: { scratch: false } }, false],
    [{ ...base, workspace: {} }, false],
  ];
  for (const [input, expected] of cases) {
    assert.equal(accepts(input), expected, JSON.stringify(input));
    // The runtime validator ignores `anyOf`, so a running workflow accepts what it accepted before.
    assert.deepEqual(validateJsonSchema(inputSchema, input), { valid: true });
  }
});

test('delegation.contract.json v1.0.0 validates execute inputs and outputs', () => {
  const contract = loadContract('delegation.contract.json');
  assert.equal(contract.version, '1.0.0');

  const op = resolveContractOperation(contract, 'execute');
  assert.ok(op, 'execute operation must exist');

  const validInput = {
    owner: 'user:default/alice',
    workspaceKey: 'delegation-1',
    brief: { instructions: 'Coordinate steps' },
    steps: [
      { id: 'step-1', title: 'Research', kind: 'agent', dod: 'Summarize findings' },
    ],
    limits: { maxSteps: 5, maxToolCalls: 20, maxTokens: 50000 },
  };
  assert.deepEqual(validateJsonSchema(op.inputSchema, validInput), { valid: true });

  const invalidInputResult = validateJsonSchema(op.inputSchema, {
    owner: '',
    workspaceKey: 'delegation-1',
    brief: {},
    steps: [],
  });
  assert.equal(invalidInputResult.valid, false);
  assert.ok(invalidInputResult.errors.length > 0);

  const validOutput = {
    delegationId: 'del-1',
    owner: 'user:default/alice',
    status: 'completed',
    summary: 'All steps finished',
    steps: [],
    usedTokens: 1000,
    toolCalls: 4,
    executionMs: 1234,
    circuitBreakerTripped: false,
  };
  assert.deepEqual(validateJsonSchema(op.outputSchema, validOutput), { valid: true });
  assert.deepEqual(validateJsonSchema(op.outputSchema, { ...validOutput, ...TOKEN_DETAIL }), { valid: true });

  const invalidOutputResult = validateJsonSchema(op.outputSchema, {
    delegationId: 'del-1',
    owner: 'user:default/alice',
    status: 'unknown-status',
    summary: 'bad',
    steps: [],
    usedTokens: 0,
    toolCalls: 0,
    executionMs: 0,
    circuitBreakerTripped: false,
  });
  assert.equal(invalidOutputResult.valid, false);
  assert.ok(invalidOutputResult.errors.length > 0);
});

test('readInput enforces required fields, scratch exemptions, branch rules, and numeric bounds', () => {
  assert.throws(() => readInput([null]), /must be a JSON object/);
  assert.throws(() => readInput([{}]), /Missing input: role, spec, repo, baseBranch/);

  // Scratch mode exempts repo and baseBranch
  const scratch = readInput([
    {
      role: 'researcher',
      workspaceKey: 'scratch-1',
      spec: 'Analyze logs',
      workspace: { scratch: true },
    },
  ]);
  assert.equal(scratch.repo, '');
  assert.equal(scratch.baseBranch, '');
  assert.equal(scratch.workspace.scratch, true);

  // targetBranch must be code-agent/*; current baseline accepts code-agent/memory* in readInput
  const coderBase = {
    role: 'coder',
    workspaceKey: 'wk-1',
    repo: 'org/repo',
    baseBranch: 'main',
    spec: 'Do work',
  };
  const withTarget = readInput([{ ...coderBase, targetBranch: 'code-agent/fix-1' }]);
  assert.equal(withTarget.targetBranch, 'code-agent/fix-1');

  assert.throws(
    () => readInput([{ ...coderBase, targetBranch: 'feature/not-agent' }]),
    /code-agent\/\*/,
  );
  assert.throws(
    () => readInput([{ ...coderBase, targetBranch: 'code-agent/../escape' }]),
    /code-agent\/\*/,
  );
  assert.equal(isMemoryBranch('code-agent/memory'), true);
  assert.equal(isMemoryBranch('code-agent/memory-1'), true);
  assert.equal(
    readInput([{ ...coderBase, targetBranch: 'code-agent/memory' }]).targetBranch,
    'code-agent/memory',
  );

  // humanAnswerTimeoutHours must be > 0 and < 24
  assert.equal(readInput([{ ...coderBase, humanAnswerTimeoutHours: 0.5 }]).humanAnswerTimeoutHours, 0.5);
  assert.equal(readInput([{ ...coderBase, humanAnswerTimeoutHours: 23.5 }]).humanAnswerTimeoutHours, 23.5);
  assert.throws(() => readInput([{ ...coderBase, humanAnswerTimeoutHours: 0 }]), /> 0 and < 24/);
  assert.throws(() => readInput([{ ...coderBase, humanAnswerTimeoutHours: -1 }]), /> 0 and < 24/);
  assert.throws(() => readInput([{ ...coderBase, humanAnswerTimeoutHours: 24 }]), /> 0 and < 24/);

  // maxRevisions and maxVerifyAttempts must be integer 1..10
  assert.equal(readInput([{ ...coderBase, maxRevisions: 1, maxVerifyAttempts: 10 }]).maxRevisions, 1);
  assert.equal(readInput([{ ...coderBase, maxRevisions: 10, maxVerifyAttempts: 1 }]).maxVerifyAttempts, 1);
  assert.throws(() => readInput([{ ...coderBase, maxRevisions: 0 }]), /between 1 and 10/);
  assert.throws(() => readInput([{ ...coderBase, maxRevisions: 11 }]), /between 1 and 10/);
  assert.throws(() => readInput([{ ...coderBase, maxVerifyAttempts: 0 }]), /between 1 and 10/);
  assert.throws(() => readInput([{ ...coderBase, maxVerifyAttempts: 11 }]), /between 1 and 10/);
});

test('frozen queue names, quota id normalization, replay patches, and workflow message definitions', () => {
  assert.equal(ORCHESTRATOR_QUEUE, 'code-agent');
  assert.equal(SANDBOX_QUEUE_PREFIX, 'agent-sandbox-');
  assert.equal(
    quotaWorkflowIdFor('  User:Default/Alice '),
    'delegation-quota:user:default/alice',
  );

  assert.equal(ASK_HUMAN_WAIT_PATCH, 'ask-human-wait');
  assert.equal(TOKEN_EXCHANGE_PATCH, 'token-exchange-ticket');
  assert.equal(WRITE_APPROVAL_PATCH, 'mcp-write-approval');
  assert.equal(REPO_ACCESS_PATCH, 'repo-access');
  assert.equal(REPO_MEMORY_PATCH, 'repo-memory');

  assert.equal(humanAnswer.name, 'humanAnswer');
  assert.equal(stopRun.name, 'stopRun');
  assert.equal(reauth.name, 'reauth');
  assert.equal(pendingQuestion.name, 'pendingQuestion');
  assert.equal(pendingReauth.name, 'pendingReauth');
  assert.equal(approveStep.name, 'approveStep');
  assert.equal(addStep.name, 'addStep');
  assert.equal(appendMessage.name, 'appendMessage');
  assert.equal(stopDelegation.name, 'stopDelegation');
  assert.equal(delegationStatus.name, 'delegationStatus');
  assert.equal(quotaSlotGranted.name, 'quotaSlotGranted');
  assert.equal(requestQuotaSlot.name, 'requestQuotaSlot');
  assert.equal(releaseQuotaSlot.name, 'releaseQuotaSlot');
  assert.equal(cancelQuotaRequest.name, 'cancelQuotaRequest');
  assert.equal(quotaState.name, 'quotaState');
});
