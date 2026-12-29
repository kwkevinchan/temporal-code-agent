import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readInput } from '../contracts/input';
import { changeTitle, fillPlaceholders, shortTitle } from './changeText';

test('the title comes from the input, else the coder, else the first line of the spec', () => {
  assert.equal(changeTitle('Given\ntitle\u0007', 'Coder title', 'Spec'), 'Given title');
  assert.equal(changeTitle(undefined, 'Coder\r\ntitle', 'Spec'), 'Coder title');
  assert.equal(changeTitle(undefined, ' \n ', 'First line\nSecond line'), 'First line');
  assert.equal(changeTitle(undefined, undefined, '\n\nFirst line'), 'First line');
});

test('a written or derived title is cut to 72 characters without splitting one', () => {
  const long = '標'.repeat(71) + '😀' + 'x'.repeat(100);
  assert.equal(shortTitle(long), '標'.repeat(71) + '😀');
  assert.equal(changeTitle(undefined, undefined, 'a'.repeat(200)), 'a'.repeat(72));
});

test('placeholders are replaced once, as plain text, and others stay', () => {
  assert.equal(
    fillPlaceholders('{{summary}} {{summary}} {{diffStat}} {{other}} {{workflowId}}', {
      summary: '$& {{diffStat}}',
      diffStat: '1 file',
    }),
    '$& {{diffStat}} $& {{diffStat}} 1 file {{other}} ',
  );
});

test('readInput refuses a template path that leaves the repository and a template that is too long', () => {
  const base = { role: 'coder', workspaceKey: 'w', repo: 'o/r', baseBranch: 'main', spec: 's' };
  for (const prTemplatePath of ['../secret.md', 'docs/../../secret.md', '/etc/passwd', 'a\0b']) {
    assert.throws(() => readInput([{ ...base, prTemplatePath }], 'wf'), /prTemplatePath must be a relative path/);
  }
  assert.throws(() => readInput([{ ...base, prTemplate: 'x'.repeat(16_001) }], 'wf'), /at most 16000/);
  const read = readInput([{ ...base, prTitle: 'T', prTemplate: '# {{summary}}', prTemplatePath: 'docs/a..b.md' }], 'wf');
  assert.deepEqual([read.prTitle, read.prTemplate, read.prTemplatePath], ['T', '# {{summary}}', 'docs/a..b.md']);
});
