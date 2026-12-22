export const DEFAULT_GRANT_AUDIENCE = 'code-agent-worker';
export const DEFAULT_GRANT_ACTION = 'temporal:start-workflow';

export type VerifyGrantInput = {
  grant?: string;
  workflowId: string;
  runId: string;
  requestedBy?: string;
  approvedBy?: string;
};

export type VerifiedGrant =
  | {
      verified: true;
      jti: string;
      requestedBy: string;
      approvedBy: string;
      expiresAt: string;
    }
  | {
      verified: false;
    };

/**
 * Core grant verification contract. Implementations validate the incoming
 * token and return verified claims (or throw a non-retryable
 * `ApplicationFailure` with type `InvalidGrant`).
 *
 * `allowWithoutGrant` and `jti` replay protection live in the core wrapper
 * (`withReplayProtection`) so adapters stay focused on signature and claims.
 */
export interface GrantVerifier {
  verify(input: VerifyGrantInput): Promise<VerifiedGrant>;
}
