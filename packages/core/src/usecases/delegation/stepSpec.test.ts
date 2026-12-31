import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { DelegationAgentStep } from '../../domain/delegation/types';
import { agentStepSpec } from './stepSpec';

const step: DelegationAgentStep = { id: 's1', title: 'Look', kind: 'agent', instructions: 'Look at it' };
const spec = (index: number, hasRepository: boolean) =>
  agentStepSpec({ instructions: 'The task' }, step, index, [], { hasRepository });

test('the first step says that there is no repository, and only when there is none', () => {
  assert.match(spec(0, false), /The task\n\nNo repository is checked out/);
  assert.doesNotMatch(spec(0, true), /No repository/);
  assert.doesNotMatch(spec(1, false), /No repository/);
});

test('a step with a repository says what the sandbox cannot do, and who publishes', () => {
  const of = (extra: Partial<DelegationAgentStep>, hasRepository = true) =>
    agentStepSpec({ instructions: 'The task' }, { ...step, ...extra }, 1, [], { hasRepository });

  assert.match(of({}), /no Git remote credentials/);
  assert.match(of({}), /does not push/);
  assert.match(of({ publishPr: true, repo: 'acme/app' }), /orchestrator commits, pushes and opens/);
  assert.doesNotMatch(of({ publishPr: true, repo: 'acme/app' }), /does not push/);
  assert.match(of({ repo: 'acme/app' }, false), /no Git remote credentials/);
  assert.doesNotMatch(of({}, false), /Sandbox boundary/);
  assert.match(of({ role: 'researcher' }), /no Git remote credentials.*read-only/);
  assert.doesNotMatch(of({ role: 'researcher' }), /edits and checks files/);
});
