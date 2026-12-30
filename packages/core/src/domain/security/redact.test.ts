import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { redactForLog, redactText } from './redact';

const header = '-----BEGIN PRIVATE KEY-----';
const key = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj';

test('a PEM key without its END line does not take the text after it', () => {
  const rest = '\nThis PR adds a guard.\n\nSummary of changes';
  assert.equal(redactText(`Check for ${header}${rest}`, []), `Check for [redacted]${rest}`);
  assert.equal(redactText(`${header}\n${key}\n${key}\n\nSummary`, []), '[redacted]\n\nSummary');
  assert.equal(redactText(`${header}\n    ${key}`, []), '[redacted]');
  assert.equal(redactText(`${header} ${key} ${key}`, []), '[redacted]');
});

test('redactForLog removes a cut-off PEM key whose line breaks JSON escaped', () => {
  for (const newline of ['\n', '\r\n']) {
    assert.deepEqual(redactForLog({ err: `${header}${newline}${key}${newline}${key}` }, []), { err: '[redacted]' });
  }
});

test('repeated headers without an END line take linear time', () => {
  const started = Date.now();
  redactText(header.repeat(20_000), []);
  assert.ok(Date.now() - started < 1000);
  // As large as a tool result may be, without running out of stack.
  assert.equal(redactText(`${header}${'\nAAAA'.repeat(1 << 21)}`, []), '[redacted]');
  redactText(`glpat-${'a'.repeat(8)}${'.a'.repeat(1 << 22)}`, []);
});

test('classic and routable GitLab tokens are removed whole', () => {
  const token = `glpat-${'a'.repeat(20)}`;
  assert.equal(redactText(`${token} ${token}.01.123456789 ${token}- ${token}.`, []), '[redacted] [redacted] [redacted] [redacted].');
});

test('text between PEM markers stays readable unless it is base64', () => {
  const footer = '-----END PRIVATE KEY-----';
  const prose = `See log ${header} drop the users table ${footer} done`;
  assert.equal(redactText(prose, []), prose);
  assert.equal(redactText(`${header}\n${key}\n${footer}`, []), '[redacted]');
  assert.deepEqual(redactForLog({ err: `${header}\n> ${key}\n> ${footer}` }, []), {
    err: `${header}\n> [redacted]\n> ${footer}`,
  });
});
