import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { pushedSummary, type Artifact } from './runText';

const pushed = {
  sha: 'abc123',
  branchUrl: 'https://example.com/tree/code-agent/a',
  compareUrl: 'https://example.com/compare/main...code-agent/a',
  files: ['a.ts', 'b.ts'],
};

const bash = (description: string): Artifact => ({ name: 'bash', description });

test('pushedSummary lists the links one per line and puts the commands in a code block', () => {
  const summary = pushedSummary(
    'Done.',
    { ...pushed, changeUrl: 'https://example.com/pull/1' },
    [bash('$ npm test -> exit 0'), bash('$ npm run lint -> exit 0')],
    '\n- **Memory**: commit added',
  );
  assert.equal(
    summary,
    [
      'Done.',
      '',
      '- **Branch**: https://example.com/tree/code-agent/a',
      '- **PR/MR**: https://example.com/pull/1',
      '- **Changed files**: a.ts, b.ts',
      '- **Memory**: commit added',
      '',
      '**Commands run in the sandbox:**',
      '```text',
      '$ npm test -> exit 0',
      '$ npm run lint -> exit 0',
      '```',
    ].join('\n'),
  );
});

test('pushedSummary has no leading blank line without an agent summary', () => {
  const summary = pushedSummary('', pushed, [], '');
  assert.ok(summary.startsWith('- **Branch**: '), summary);
  assert.ok(
    summary.includes(
      '- **Open a PR**: https://example.com/compare/main...code-agent/a (no PR opened; waiting for review)',
    ),
  );
});

test('pushedSummary uses a longer fence than the backticks of a command', () => {
  const summary = pushedSummary('Done.', pushed, [bash("$ echo '```' -> exit 0")], '');
  assert.ok(summary.endsWith("````text\n$ echo '```' -> exit 0\n````"), summary);
});

test('pushedSummary stays within 2000 characters with long lists', () => {
  const summary = pushedSummary(
    'x'.repeat(5000),
    { ...pushed, files: Array.from({ length: 100 }, (_, i) => `packages/service-${i}/index.ts`) },
    [bash('y'.repeat(2000))],
    '',
  );
  assert.ok(Array.from(summary).length <= 2000, `got ${Array.from(summary).length}`);
});
