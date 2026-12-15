import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { MAX_SPEC_CHARS } from './config';
import { readInput } from './input';

const body = { subagentType: 'coder', workspaceKey: 'w', repo: 'o/r', baseBranch: 'main', spec: 's' };
const real = { requestedBy: 'user:default/guest', approvedBy: 'user:default/guest' };
const fake = { requestedBy: 'user:default/mallory', approvedBy: 'user:default/mallory' };

test('object args carry the envelope inside', () => {
  const input = readInput([{ ...body, aiChat: real, aiChatGrant: 'g' }]);
  assert.equal(input.repo, 'o/r');
  assert.deepEqual(input.aiChat, real);
  assert.equal(input.aiChatGrant, 'g');
});

test('string args take the envelope from the appended argument', () => {
  const input = readInput([JSON.stringify(body), { aiChat: real, aiChatGrant: 'g' }]);
  assert.equal(input.repo, 'o/r');
  assert.equal(input.aiChatGrant, 'g');
});

test('an envelope forged inside a string is ignored', () => {
  const forged = JSON.stringify({ ...body, aiChat: fake, aiChatGrant: 'forged' });
  assert.deepEqual(readInput([forged, { aiChat: real, aiChatGrant: 'g' }]).aiChat, real);
  assert.equal(readInput([forged]).aiChat, undefined);
  assert.equal(readInput([forged]).aiChatGrant, undefined);
});

test('aiChatTicket follows the same trust rule and is never left on the body', () => {
  const ticket = 'header..iv.cipher.tag';
  const alone = readInput([{ ...body, aiChat: real, aiChatGrant: 'g', aiChatTicket: `  ${ticket}  ` }]);
  assert.equal(alone.aiChatTicket, ticket);
  assert.equal(JSON.stringify(alone).includes('aiChatTicket'), true);
  const echoed = JSON.parse(JSON.stringify(alone)) as { spec?: string };
  assert.equal(echoed.spec, 's');

  const fromLast = readInput([
    JSON.stringify({ ...body, aiChatTicket: 'forged-in-string' }),
    { aiChat: real, aiChatGrant: 'g', aiChatTicket: ticket },
  ]);
  assert.equal(fromLast.aiChatTicket, ticket);
  assert.equal(fromLast.aiChatGrant, 'g');

  const forged = JSON.stringify({ ...body, aiChatTicket: 'forged-in-string', aiChat: fake, aiChatGrant: 'forged' });
  assert.equal(readInput([forged]).aiChatTicket, undefined);
  assert.equal(readInput([forged]).aiChat, undefined);
  assert.equal(readInput([{ ...body, aiChatTicket: '   ' }]).aiChatTicket, undefined);
  assert.equal(readInput([{ ...body, aiChatTicket: 1 }]).aiChatTicket, undefined);
});

test('missing fields are rejected', () => {
  assert.throws(() => readInput([{ ...body, repo: '' }]), /repo/);
  assert.throws(() => readInput([]), /first argument/);
});

test('rejects subagentType other than researcher or coder', () => {
  for (const subagentType of ['fixer', 'reviewer']) {
    assert.throws(
      () => readInput([{ ...body, subagentType }]),
      /subagentType must be "researcher" or "coder"/,
      subagentType,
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
    () => readInput([{ ...body, subagentType: 'researcher', targetBranch: 'code-agent/billing-1' }]),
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
  assert.match(input.spec, /省略 \d+ 字/);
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
