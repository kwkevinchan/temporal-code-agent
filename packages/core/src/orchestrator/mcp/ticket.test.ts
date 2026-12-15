import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  decodeExchangeKey,
  decryptTicket,
  encryptTicket,
  readJwtExp,
  TicketError,
  type TicketHeader,
  type TicketPayload,
} from './ticket';

const key = Buffer.alloc(32, 7);

function header(extra: Partial<TicketHeader> = {}): TicketHeader {
  return {
    alg: 'dir',
    enc: 'A256GCM',
    workflowId: 'wf-1',
    requestedBy: 'user:default/alice',
    exp: 1_800_000_000,
    trigger: 'user',
    ...extra,
  };
}

const payload: TicketPayload = { accessToken: 'access-token-value', refreshToken: 'refresh-token-value' };

test('encrypt and decrypt a compact JWE with an empty encrypted key', () => {
  const compact = encryptTicket(key, header(), payload);
  const parts = compact.split('.');
  assert.equal(parts.length, 5);
  assert.equal(parts[1], '');
  assert.equal(Buffer.from(parts[2], 'base64url').length, 12);
  assert.equal(Buffer.from(parts[4], 'base64url').length, 16);
  const opened = decryptTicket(key, compact);
  assert.deepEqual(opened.payload, payload);
  assert.equal(opened.header.workflowId, 'wf-1');
  assert.equal(opened.header.trigger, 'user');
  assert.equal(opened.header.alg, 'dir');
  assert.equal(opened.header.enc, 'A256GCM');
  const protectedJson = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as TicketHeader;
  assert.deepEqual(protectedJson, header());
});

test('a wrong key, a tampered header, and a wrong alg or enc are rejected', () => {
  const compact = encryptTicket(key, header({ trigger: 'model' }), payload);
  assert.throws(
    () => decryptTicket(Buffer.alloc(32, 8), compact),
    (error: TicketError) => error instanceof TicketError && error.code === 'auth',
  );

  const parts = compact.split('.');
  const tampered = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as TicketHeader;
  tampered.workflowId = 'other-workflow';
  parts[0] = Buffer.from(JSON.stringify(tampered)).toString('base64url');
  assert.throws(
    () => decryptTicket(key, parts.join('.')),
    (error: TicketError) => error instanceof TicketError && error.code === 'auth',
  );

  const wrongAlg = fakeCompact({ alg: 'RSA-OAEP', enc: 'A256GCM' });
  assert.throws(
    () => decryptTicket(key, wrongAlg),
    (error: TicketError) => error instanceof TicketError && error.code === 'unsupported',
  );
  const wrongEnc = fakeCompact({ alg: 'dir', enc: 'A128GCM' });
  assert.throws(
    () => decryptTicket(key, wrongEnc),
    (error: TicketError) => error instanceof TicketError && error.code === 'unsupported',
  );
});

test('decodeExchangeKey accepts base64 and base64url and rejects other lengths', () => {
  const raw = Buffer.alloc(32, 3);
  assert.deepEqual(decodeExchangeKey(raw.toString('base64')), raw);
  assert.deepEqual(decodeExchangeKey(raw.toString('base64url')), raw);
  assert.throws(() => decodeExchangeKey(Buffer.alloc(16).toString('base64')), /32 bytes/);
  assert.throws(() => decodeExchangeKey(''), /empty/);
});

test('readJwtExp reads an exp claim and ignores a token that is not a JWT', () => {
  const body = Buffer.from(JSON.stringify({ exp: 1_700_000_000 })).toString('base64url');
  assert.equal(readJwtExp(`aaa.${body}.sig`), 1_700_000_000);
  assert.equal(readJwtExp('not-a-jwt'), undefined);
});

function fakeCompact(fields: { alg: string; enc: string }): string {
  const protectedHeader = Buffer.from(
    JSON.stringify({
      ...fields,
      workflowId: 'wf-1',
      requestedBy: 'user:default/alice',
      exp: 1_800_000_000,
      trigger: 'user',
    }),
  ).toString('base64url');
  return [protectedHeader, '', Buffer.alloc(12).toString('base64url'), Buffer.from('x').toString('base64url'), Buffer.alloc(16).toString('base64url')].join(
    '.',
  );
}
