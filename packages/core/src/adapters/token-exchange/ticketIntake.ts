import { decryptTicket, TicketError, type TicketHeader, type TicketPayload } from './ticket';

export type TicketIntake =
  | { ok: true; header: TicketHeader; payload: TicketPayload & { refreshToken: string } }
  | { ok: false; reason: string };

/**
 * Decrypts a ticket and checks that it belongs to this workflow and person.
 * `exp` is an intake deadline: it is checked here once, when the ticket arrives.
 */
export function openAndVerifyTicket(
  key: Buffer,
  ticket: string,
  expected: { workflowId: string; requestedBy: string | null; verified?: boolean; now: number },
): TicketIntake {
  const refuse = (reason: string): TicketIntake => ({ ok: false, reason });
  let opened: { header: TicketHeader; payload: TicketPayload };
  try {
    opened = decryptTicket(key, ticket);
  } catch (error) {
    const unsupported = error instanceof TicketError && error.code === 'unsupported';
    return refuse(unsupported ? 'unsupported alg or enc' : 'could not decrypt');
  }
  const { header, payload } = opened;
  if (expected.verified === false) return refuse('grant was not verified');
  if (header.workflowId !== expected.workflowId) return refuse('workflow id does not match');
  if (header.requestedBy !== expected.requestedBy) return refuse('requestedBy does not match');
  if (header.exp * 1000 <= expected.now) return refuse('past its intake deadline');
  const { refreshToken } = payload;
  if (!refreshToken) return refuse('no refresh token');
  return { ok: true, header, payload: { ...payload, refreshToken } };
}
