const APPROVAL_WORDS: ReadonlySet<string> = new Set([
  'approve',
  'approved',
  'yes',
  'ok',
  'lgtm',
  '核准',
  '同意',
  '好',
  '可以',
  '沒問題',
]);

/**
 * A reply approves every pending call only when the whole reply is an approval
 * word. Case, surrounding whitespace, and trailing periods or exclamation marks
 * are ignored. Everything else rejects them, and the trimmed reply is the
 * reason.
 */
export function parseApprovalReply(answer: string): { decision: 'approve' } | { decision: 'reject'; reason: string } {
  const reply = answer.trim();
  const word = reply.replace(/[.。!！]+$/u, '').toLowerCase();
  return APPROVAL_WORDS.has(word) ? { decision: 'approve' } : { decision: 'reject', reason: reply };
}
