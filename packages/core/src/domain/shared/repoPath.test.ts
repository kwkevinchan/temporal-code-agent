import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { runCodeAgentWorkflow, type CodeAgentWorkflowDeps } from '../../adapters/temporal-workflow/codeAgentEntry';
import type { PendingWriteApprovals } from '../../adapters/temporal-activities';
import { referenceRepoDirName, sha256Hex } from './repoPath';
import { FakeSandboxProvider } from '../../adapters/sandbox-fake/fakeProvider';
import type { PendingQuestion } from '../../usecases/code-agent/waitLoop';
import type { WaitRuntime } from '../../usecases/ports/workflowRuntime';

function nodeSha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function nodeReferenceRepoDirName(repo: string): string {
  const flat = repo.replace(/\//g, '__');
  if (flat.length <= 200) return flat;
  return `${flat.slice(0, 180)}-${nodeSha256(repo).slice(0, 16)}`;
}

test('sha256Hex matches node:crypto across empty, short, block-boundary, and UTF-8 inputs', () => {
  const inputs = [
    '',
    'abc',
    'a'.repeat(54),
    'a'.repeat(55),
    'a'.repeat(56),
    'a'.repeat(63),
    'a'.repeat(64),
    'a'.repeat(65),
    'a'.repeat(119),
    'a'.repeat(120),
    'a'.repeat(128),
    'group/subgroup/repo-中文-🚀-café',
    'αβγδ'.repeat(25),
    '🚀'.repeat(20),
  ];

  for (const input of inputs) {
    assert.equal(sha256Hex(input), nodeSha256(input), `mismatch for input length ${input.length}`);
  }
});

test('referenceRepoDirName matches sandbox reference checkout naming for <=200 and >200 char multi-segment repo paths', () => {
  const shortRepo = 'group/subgroup/service';
  assert.equal(referenceRepoDirName(shortRepo), 'group__subgroup__service');
  assert.equal(referenceRepoDirName(shortRepo), nodeReferenceRepoDirName(shortRepo));

  const exact200 = `${'a'.repeat(100)}/${'b'.repeat(98)}`; // flat: 100 + 2 + 98 = 200
  assert.equal(exact200.replace(/\//g, '__').length, 200);
  assert.equal(referenceRepoDirName(exact200), nodeReferenceRepoDirName(exact200));

  const over200 = `${'group'.repeat(10)}/${'sub'.repeat(20)}/${'nested'.repeat(15)}/${'service'.repeat(10)}`;
  assert.ok(over200.replace(/\//g, '__').length > 200);
  const actual = referenceRepoDirName(over200);
  const expected = nodeReferenceRepoDirName(over200);
  assert.equal(actual, expected);
  assert.equal(actual.length, 180 + 1 + 16);
});

test('runCodeAgentWorkflow injects truncated referenceRepoDirName for >200 char approved reference repo', async () => {
  const longRepo = `${'org-group'.repeat(5)}/${'sub-team'.repeat(8)}/${'platform'.repeat(8)}/${'shared-lib'.repeat(6)}`;
  assert.ok(longRepo.replace(/\//g, '__').length > 200);
  const expectedRefPath = `refs/billing/abcdef123456/${nodeReferenceRepoDirName(longRepo)}`;

  const sandbox = new FakeSandboxProvider({
    execResult: (_handle, _input, call) => ({ summary: call === 1 ? 'asked' : 'continued', artifacts: [] }),
  });

  const handlers = new Map<
    string,
    { handler: (...args: unknown[]) => unknown; validator?: (...args: unknown[]) => void }
  >();
  let question: PendingQuestion | undefined;
  let approvalsRead = 0;

  const runtime: WaitRuntime = {
    patched: () => true,
    upsertSearchAttributes: () => {},
    setHandler: (def, handler, options) => {
      handlers.set(def.name, { handler, validator: options?.validator });
    },
    condition: async fn => {
      if (fn()) return true;
      question = handlers.get('pendingQuestion')?.handler() as PendingQuestion | undefined;
      const answerEntry = handlers.get('humanAnswer');
      const payload = { answer: 'approve', answeredBy: 'user:erin' };
      answerEntry?.validator?.(payload);
      answerEntry?.handler(payload);
      return fn();
    },
    sleep: async () => {},
    log: { info: () => {}, warn: () => {} },
    now: () => 0,
  };

  const orchestrator = {
    verifyGrant: async () => ({ verified: false as const }),
    issueRunKey: async () => ({ key: 'rk-test', token: 'tok', ttlSeconds: 3600 }),
    sourceFor: async () => ({ repo: 'owner/repo', branch: 'main' }),
    revokeRunKey: async () => ({ usedTokens: 0 }),
    acceptTicket: async () => ({ accepted: false }),
    refreshUserTicket: async () => ({ refreshed: false }),
    reauthStatus: async () => ({ waiting: false }),
    acceptReauthTicket: async () => ({ accepted: false }),
    clearReauth: async () => {},
    pendingWriteApprovals: async (): Promise<PendingWriteApprovals> => {
      approvalsRead += 1;
      if (approvalsRead === 1) {
        return {
          pending: [],
          repoAccess: [
            { id: 'r1', repo: longRepo, branch: 'main', reason: 'inspect helper', requestedAt: '2025-01-01T00:00:00.000Z' },
          ],
        };
      }
      return { pending: [], repoAccess: [] };
    },
    decideWriteApprovals: async () => {},
    clearAddedRepos: async () => {},
  } as unknown as CodeAgentWorkflowDeps['orchestrator'];

  const git = {
    pushAndOpenPR: async () => ({ branch: 'main', commit: 'abc', pushed: false }),
    countAgentRevisions: async () => 0,
  } as unknown as CodeAgentWorkflowDeps['git'];

  const deps: CodeAgentWorkflowDeps = {
    sandboxProvider: sandbox,
    orchestrator,
    git,
    runtime,
    nonCancellable: fn => fn(),
    workflowInfo: () => ({
      workflowId: 'wf-ref-long',
      runId: '00000000-0000-0000-0000-abcdef123456',
    }),
  };

  const result = await runCodeAgentWorkflow(
    [
      {
        role: 'researcher',
        workspaceKey: 'billing',
        repo: 'owner/repo',
        baseBranch: 'main',
        spec: 'compare long repo',
      },
    ],
    deps,
  );

  assert.equal(result.summary, 'continued');
  assert.equal(question?.reason, 'repo_access');
  assert.equal(sandbox.executed.length, 2);
  assert.ok(
    sandbox.executed[1].input.spec.includes(expectedRefPath),
    `expected next round spec to include ${expectedRefPath}, got:\n${sandbox.executed[1].input.spec}`,
  );
});
