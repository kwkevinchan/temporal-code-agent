import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { truncateHeadTail } from './truncate';

test('short and exact-length strings are returned unchanged', () => {
  assert.equal(truncateHeadTail('hello world', 100), 'hello world');
  assert.equal(truncateHeadTail('abcde', 5), 'abcde');
  assert.equal(truncateHeadTail('', 10), '');
  assert.equal(truncateHeadTail('anything', 0), '');
});

test('long string keeps both head and tail with an exact omitted character count', () => {
  const head = 'HEAD_MARKER_START: ';
  const middle = 'm'.repeat(3000);
  const tail = ' :TAIL_CONCLUSION_END';
  const full = `${head}${middle}${tail}`;

  const out = truncateHeadTail(full, 200);
  assert.ok(out.length <= 200, `expected <= 200 chars, got ${out.length}`);
  assert.ok(out.startsWith(head), 'must preserve head');
  assert.ok(out.endsWith(tail), 'must preserve tail');

  const match = /\n\.\.\. \[(\d+) characters omitted\] \.\.\.\n/.exec(out);
  assert.ok(match, `missing omission marker in: ${out}`);
  const omitted = Number(match[1]);
  const keptHead = out.slice(0, match.index);
  const keptTail = out.slice(match.index + match[0].length);
  assert.equal(keptHead + full.slice(keptHead.length, full.length - keptTail.length) + keptTail, full);
  assert.equal(omitted, full.length - keptHead.length - keptTail.length);
});

test('handles omitted count crossing digit boundary without exceeding maxChars', () => {
  for (const len of [100, 105, 110, 1000, 1020, 10_000, 10_050]) {
    const input = 'A' + 'x'.repeat(len - 2) + 'Z';
    const out = truncateHeadTail(input, 60);
    assert.ok(out.length <= 60, `len=${len} produced ${out.length} > 60`);
    assert.ok(out.startsWith('A'));
    assert.ok(out.endsWith('Z'));
    const match = /\n\.\.\. \[(\d+) characters omitted\] \.\.\.\n/.exec(out);
    assert.ok(match);
    const kept = out.length - match[0].length;
    assert.equal(Number(match[1]), input.length - kept);
  }
});

test('falls back cleanly when maxChars is smaller than the marker', () => {
  const out = truncateHeadTail('0123456789abcdef', 8);
  assert.equal(out, '89abcdef');
  assert.equal(out.length, 8);
});

test('does not split emoji surrogate pairs and counts Unicode code points', () => {
  const input = '😀'.repeat(3000);
  const out = truncateHeadTail(input, 200);
  assert.ok(Array.from(out).length <= 200);
  // No lone surrogates anywhere in output.
  assert.equal(/[\uD800-\uDFFF]/.test(out.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), false);
  const match = /\n\.\.\. \[(\d+) characters omitted\] \.\.\.\n/.exec(out);
  assert.ok(match);
  const kept = Array.from(out).length - Array.from(match[0]).length;
  assert.equal(Number(match[1]), 3000 - kept);
});
