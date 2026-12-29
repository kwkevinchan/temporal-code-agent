import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { MAX_SPEC_CHARS } from '../shared/constants';
import { readInput as readWorkflowInput } from './input';

const readInput = (args: unknown[], workflowId = 'wf-test') => readWorkflowInput(args, workflowId);

const body = { role: 'coder', workspaceKey: 'w', repo: 'o/r', baseBranch: 'main', spec: 's' };
const delegation = {
  requestedBy: 'user:default/guest',
  approvedBy: 'user:default/guest',
  grant: 'g',
  ticket: 'header..iv.cipher.tag',
};

test('structured object input parses neutral delegation envelope and trims ticket', () => {
  const input = readInput([
    {
      ...body,
      delegation: { ...delegation, ticket: `  ${delegation.ticket}  ` },
    },
  ]);
  assert.equal(input.repo, 'o/r');
  assert.equal(input.role, 'coder');
  assert.deepEqual(input.delegation, delegation);
  assert.equal(input.spec, 's');
});

test('string args and non-object inputs are rejected (no legacy JSON-string envelope parsing)', () => {
  assert.throws(() => readInput([JSON.stringify(body)]), /JSON object/);
  assert.throws(() => readInput([JSON.stringify(body), { delegation }]), /JSON object/);
  assert.throws(() => readInput([null]), /JSON object/);
  assert.throws(() => readInput([[body]]), /JSON object/);
  assert.throws(() => readInput([]), /JSON object/);
});

test('delegation validates field types and ignores empty strings', () => {
  assert.equal(readInput([{ ...body, delegation: { ticket: '   ' } }]).delegation, undefined);
  assert.throws(() => readInput([{ ...body, delegation: 'bad' }]), /delegation must be an object/);
  assert.throws(() => readInput([{ ...body, delegation: { ticket: 123 } }]), /delegation\.ticket must be a string/);
});

test('missing fields are rejected', () => {
  assert.throws(() => readInput([{ ...body, repo: '' }]), /repo/);
  assert.throws(() => readInput([{ workspaceKey: 'w', repo: 'o/r', baseBranch: 'main', spec: 's' }]), /role/);
});

test('an omitted workspaceKey is derived from the workflow ID, the same on every replay', () => {
  const { workspaceKey: _, ...withoutKey } = body;
  const prefix = 'delegation:'.repeat(10);
  const ids = ['PR_42:Revise', '修復-登入 Bug', '修復', `${prefix}a`, `${prefix}b`];
  const keys = ids.map(id => readInput([withoutKey], id).workspaceKey);
  for (const [index, key] of keys.entries()) {
    assert.match(key, /^[a-z0-9][a-z0-9-]{0,62}$/, ids[index]);
    assert.equal(readInput([{ ...withoutKey, workspaceKey: undefined }], ids[index]).workspaceKey, key);
  }
  assert.equal(keys[0], 'pr-42-revise');
  assert.equal(keys[1], 'bug');
  assert.match(keys[2], /^wf-[0-9a-f]{8}$/);
  assert.equal(keys[3].length, 63);
  assert.notEqual(keys[3], keys[4]);
});

test('a given workspaceKey is kept when valid and rejected when not', () => {
  assert.equal(readInput([{ ...body, workspaceKey: 'fix-login-1' }], 'other-id').workspaceKey, 'fix-login-1');
  for (const workspaceKey of ['', '  ', 'Fix', 'fix_login', '-fix', '修復', 'a'.repeat(64), 1, null]) {
    assert.throws(() => readInput([{ ...body, workspaceKey }]), /workspaceKey must match/, String(workspaceKey));
  }
});

test('rejects role other than researcher or coder', () => {
  for (const role of ['fixer', 'reviewer']) {
    assert.throws(
      () => readInput([{ ...body, role }]),
      /role must be "researcher" or "coder"/,
      role,
    );
  }
});

test('targetBranch must be a code-agent/* branch', () => {
  const input = readInput([{ ...body, targetBranch: 'code-agent/billing-1' }]);
  assert.equal(input.targetBranch, 'code-agent/billing-1');
  assert.throws(() => readInput([{ ...body, targetBranch: 'main' }]), /targetBranch must be a code-agent\/\*/);
  assert.throws(
    () => readInput([{ ...body, targetBranch: 'code-agent/../escape' }]),
    /targetBranch must be a code-agent\/\*/,
  );
  assert.throws(() => readInput([{ ...body, targetBranch: '' }]), /targetBranch must be a code-agent\/\*/);
  assert.throws(
    () => readInput([{ ...body, role: 'researcher', targetBranch: 'code-agent/billing-1' }]),
    /only valid for coder/,
  );
});

test('maxRevisions defaults to unset (workflow uses 3) and rejects values outside 1..10', () => {
  assert.equal(readInput([body]).maxRevisions, undefined);
  assert.equal(readInput([{ ...body, maxRevisions: 1 }]).maxRevisions, 1);
  assert.equal(readInput([{ ...body, maxRevisions: 10 }]).maxRevisions, 10);
  for (const maxRevisions of [0, 11, 1.5, -1]) {
    assert.throws(() => readInput([{ ...body, maxRevisions }]), /maxRevisions/, String(maxRevisions));
  }
});

test('readInput truncates a very large spec with truncateHeadTail', () => {
  const spec = `HEAD_SPEC_${'x'.repeat(MAX_SPEC_CHARS)}_TAIL_END`;
  const input = readInput([{ ...body, spec }]);
  assert.ok(Array.from(input.spec).length <= MAX_SPEC_CHARS);
  assert.ok(input.spec.startsWith('HEAD_SPEC_'));
  assert.ok(input.spec.endsWith('_TAIL_END'));
  assert.match(input.spec, /\d+ characters omitted/);
  assert.equal(readInput([{ ...body, spec: 'short' }]).spec, 'short');
});

test('targetBranch rejects a code-agent/* baseBranch so the revision cap cannot be bypassed', () => {
  assert.throws(
    () => readInput([{ ...body, baseBranch: 'code-agent/billing-1', targetBranch: 'code-agent/billing-1' }]),
    /baseBranch must not be a code-agent/,
  );
  assert.throws(
    () => readInput([{ ...body, targetBranch: 'code-agent/' + 'a'.repeat(120) }]),
    /targetBranch must be a code-agent/,
  );
});

test('approvers must be group: or user: refs, at most 20', () => {
  const input = readInput([{ ...body, approvers: ['group:platform', 'user:default/alice'] }]);
  assert.deepEqual(input.approvers, ['group:platform', 'user:default/alice']);
  assert.throws(() => readInput([{ ...body, approvers: ['alice'] }]), /approvers\[0\]/);
  assert.throws(() => readInput([{ ...body, approvers: ['group:'] }]), /approvers\[0\]/);
  assert.throws(() => readInput([{ ...body, approvers: [] }]), /approvers must be a non-empty array/);
  assert.throws(
    () => readInput([{ ...body, approvers: Array.from({ length: 21 }, (_, i) => `user:u${i}`) }]),
    /at most 20/,
  );
});

test('humanAnswerTimeoutHours must be > 0 and < 24', () => {
  assert.equal(readInput([{ ...body, humanAnswerTimeoutHours: 6 }]).humanAnswerTimeoutHours, 6);
  assert.equal(readInput([body]).humanAnswerTimeoutHours, undefined);
  for (const humanAnswerTimeoutHours of [0, 24, -1, Number.NaN, 48]) {
    assert.throws(
      () => readInput([{ ...body, humanAnswerTimeoutHours }]),
      /humanAnswerTimeoutHours/,
      String(humanAnswerTimeoutHours),
    );
  }
});

test('contracts/code-agent.contract.json defines versioned execute input/output schemas', () => {
  const contractPath = resolve(__dirname, '../../../../../contracts/code-agent.contract.json');
  const contract = JSON.parse(readFileSync(contractPath, 'utf8')) as {
    version: string;
    operations: Array<{ name: string; inputSchema: { required: string[] }; outputSchema: { required: string[] } }>;
  };
  assert.equal(contract.version, '1.0.0');
  assert.equal(contract.operations.length, 1);
  assert.equal(contract.operations[0].name, 'execute');
  assert.deepEqual(contract.operations[0].inputSchema.required, ['role', 'spec']);
  assert.deepEqual(contract.operations[0].outputSchema.required, ['summary', 'artifacts', 'usedTokens']);
});
