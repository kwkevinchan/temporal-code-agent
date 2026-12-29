import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { noChangesResult } from './coderResult';

const base = { summary: '不用改', artifacts: [{ name: 'bash', description: 'npm test' }] };

test('an empty or missing patchRef ends the run with a no-changes report', () => {
  for (const patchRef of [undefined, { id: 'patch-00000000000000000000000000000000', bytes: 0, sha256: 'a'.repeat(64) }]) {
    const out = noChangesResult({ ...base, patchRef }, 42);
    assert.ok(out);
    assert.match(out.summary, /^不用改\n\nNo changes/);
    assert.deepEqual(out.artifacts, base.artifacts);
    assert.equal(out.usedTokens, 42);
    assert.equal('patchRef' in out, false);
  }
});

test('a real patchRef still goes on to the push', () => {
  assert.equal(
    noChangesResult(
      { ...base, patchRef: { id: 'patch-00000000000000000000000000000001', bytes: 120, sha256: 'b'.repeat(64) } },
      1,
    ),
    undefined,
  );
});

test('the summary stays within 2000 characters and preserves both head and tail', () => {
  const out = noChangesResult({ ...base, summary: 'START_' + 'x'.repeat(2500) + '_END' }, 0);
  assert.ok(out);
  assert.ok(out.summary.length <= 2000);
  assert.ok(out.summary.startsWith('START_'));
  assert.ok(out.summary.endsWith('No changes: the coder changed no files, so no branch was pushed.'));
  assert.match(out.summary, /\[\d+ characters omitted\]/);
});
