/**
 * Approval words. An English word must stand alone or be followed by
 * whitespace or punctuation, so "okay" or "yesterday" do not approve.
 */
const APPROVAL_RE = /^(?:(?:approved?|yes|ok)(?=$|[\s\p{P}])|核准|同意)/u;

/**
 * A reply approves every pending call only when the trimmed text starts with
 * an approval word. Everything else rejects them, and the trimmed reply is
 * the reason.
 */
export function parseApprovalReply(answer: string): { decision: 'approve' } | { decision: 'reject'; reason: string } {
  const reply = answer.trim();
  return APPROVAL_RE.test(reply.toLowerCase()) ? { decision: 'approve' } : { decision: 'reject', reason: reply };
}
