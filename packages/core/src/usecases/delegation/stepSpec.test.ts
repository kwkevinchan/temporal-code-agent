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
