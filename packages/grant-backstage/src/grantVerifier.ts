import { ApplicationFailure } from '@temporalio/activity';
import { verifyAsyncTaskGrant } from '@kwkevinchan/backstage-plugin-ai-chat-common';
import {
  DEFAULT_GRANT_ACTION,
  DEFAULT_GRANT_AUDIENCE,
  type GrantVerifier,
  type VerifiedGrant,
  type VerifyGrantInput,
} from '@temporal-code-agent/core/grant';

export type BackstageGrantVerifierOptions = {
  /** Shared HMAC secret (at least 32 chars). Lives only on the orchestrator. */
  secret?: string;
  audience?: string;
  action?: string;
  now?: () => Date;
};

/**
 * Optional Backstage AI Chat adapter for `GrantVerifier`.
 * Verifies HMAC signatures and claims produced by
 * `@kwkevinchan/backstage-plugin-ai-chat-common`.
 *
 * Wrap with `withReplayProtection` from `orchestrator/grant` to add
 * `allowWithoutGrant` and `jti` replay protection.
 */
export class BackstageGrantVerifier implements GrantVerifier {
  private readonly secret: string | undefined;
  private readonly audience: string;
  private readonly action: string;
  private readonly now: () => Date;

  constructor(options: BackstageGrantVerifierOptions = {}) {
    this.secret = options.secret;
    this.audience = options.audience || DEFAULT_GRANT_AUDIENCE;
    this.action = options.action || DEFAULT_GRANT_ACTION;
    this.now = options.now ?? (() => new Date());
  }

  async verify(input: VerifyGrantInput): Promise<VerifiedGrant> {
    if (!input.grant) {
      throw ApplicationFailure.nonRetryable('grant: missing', 'InvalidGrant');
    }

    if (!this.secret || this.secret.length < 32) {
      throw ApplicationFailure.nonRetryable(
        'grant: secret not configured',
        'InvalidGrant',
      );
    }

    // verifyAsyncTaskGrant skips undefined binding fields; require both
    // envelope identities so args.aiChat cannot be omitted or forged.
    if (!input.requestedBy || !input.approvedBy) {
      throw ApplicationFailure.nonRetryable('grant: binding', 'InvalidGrant');
    }

    const result = await verifyAsyncTaskGrant({
      token: input.grant,
      secret: this.secret,
      now: this.now(),
      binding: {
        audience: this.audience,
        action: this.action,
        taskId: input.workflowId,
        requestedBy: input.requestedBy,
        approvedBy: input.approvedBy,
      },
    });

    if (!result.ok) {
      throw ApplicationFailure.nonRetryable(
        `grant: ${result.reason}`,
        'InvalidGrant',
      );
    }

    return {
      verified: true,
      jti: result.claims.jti,
      requestedBy: result.claims.requestedBy,
      approvedBy: result.claims.approvedBy,
      expiresAt: result.claims.expiresAt,
    };
  }
}
