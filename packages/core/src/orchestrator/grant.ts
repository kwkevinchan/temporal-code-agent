import { ApplicationFailure } from '@temporalio/activity';
import { MemoryJtiStore, type JtiStore } from './store';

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

export type ReplayProtectionOptions = {
  /** Opt-in escape hatch for local dev without a grant. Defaults to false (deny). */
  allowWithoutGrant?: boolean;
  now?: () => Date;
  /** Backing store for consumed jti values (defaults to in-memory). */
  jtiStore?: JtiStore;
};

/**
 * Wraps any `GrantVerifier` with `allowWithoutGrant` handling and `jti` replay
 * protection backed by `JtiStore`.
 *
 * Note: with the default in-memory `JtiStore`, the `jti` table lives in
 * orchestrator memory and is cleared on process restart. Within a grant's
 * remaining TTL (at most 300 s) after a restart, the same grant could start a
 * new run for the same `workflowId` if the previous run already ended; pair
 * with `ORCHESTRATOR_STORE=postgres` or `workflowIdReusePolicy: REJECT_DUPLICATE`
 * when replay protection must survive orchestrator restarts.
 */
export function withReplayProtection(
  verifier: GrantVerifier,
  options: ReplayProtectionOptions = {},
): GrantVerifier {
  const allowWithoutGrant = options.allowWithoutGrant === true;
  const now = options.now ?? (() => new Date());
  const jtiStore = options.jtiStore ?? new MemoryJtiStore(() => now().getTime());

  return {
    async verify(input: VerifyGrantInput): Promise<VerifiedGrant> {
      if (!input.grant) {
        if (allowWithoutGrant) {
          return { verified: false };
        }
        throw ApplicationFailure.nonRetryable('grant: missing', 'InvalidGrant');
      }

      const result = await verifier.verify(input);
      if (!result.verified) {
        throw ApplicationFailure.nonRetryable('grant: unverified', 'InvalidGrant');
      }

      const runKey = `${input.workflowId}/${input.runId}`;
      const parsedExpiry = Date.parse(result.expiresAt);
      const expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : now().getTime() + 300_000;
      const accepted = await jtiStore.consume(result.jti, expiresAtMs, runKey);
      if (!accepted) {
        throw ApplicationFailure.nonRetryable('grant: replay', 'InvalidGrant');
      }

      return result;
    },
  };
}

/**
 * Default core verifier when no external grant adapter is configured.
 * Denies all runs unless `allowWithoutGrant` is explicitly enabled and no
 * grant token is supplied.
 */
export function createDefaultGrantVerifier(
  options: { allowWithoutGrant?: boolean } = {},
): GrantVerifier {
  const rejectAll: GrantVerifier = {
    async verify() {
      throw ApplicationFailure.nonRetryable(
        'grant: secret not configured',
        'InvalidGrant',
      );
    },
  };
  return withReplayProtection(rejectAll, {
    allowWithoutGrant: options.allowWithoutGrant,
  });
}

export type GrantVerifierFromEnvOptions = {
  now?: () => Date;
  jtiStore?: JtiStore;
  /** Optional custom GrantVerifier to wrap with replay protection. */
  verifier?: GrantVerifier;
  /** Optional async loader invoked when ASYNC_TASK_GRANT_SECRET is set. */
  loadVerifier?: (env: NodeJS.ProcessEnv, options: { now?: () => Date }) => Promise<GrantVerifier>;
};

/**
 * Builds the orchestrator `GrantVerifier` from environment variables.
 * Core has zero dependency on any grant adapter package; callers pass a
 * custom `verifier` or `loadVerifier` (for example from a grant adapter
 * package) when `ASYNC_TASK_GRANT_SECRET` is configured.
 */
export async function createGrantVerifierFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: GrantVerifierFromEnvOptions = {},
): Promise<GrantVerifier> {
  const allowWithoutGrant = env.ALLOW_UNVERIFIED_RUNS === 'true';

  if (options.verifier) {
    return withReplayProtection(options.verifier, {
      allowWithoutGrant,
      now: options.now,
      jtiStore: options.jtiStore,
    });
  }

  const secret = env.ASYNC_TASK_GRANT_SECRET;
  if (!secret) {
    return createDefaultGrantVerifier({ allowWithoutGrant });
  }

  if (!options.loadVerifier) {
    throw new Error(
      'ASYNC_TASK_GRANT_SECRET is set, but no GrantVerifier adapter was configured. ' +
        'Install a grant adapter package or provide a custom GrantVerifier.',
    );
  }

  const adapter = await options.loadVerifier(env, { now: options.now });
  return withReplayProtection(adapter, {
    allowWithoutGrant,
    now: options.now,
    jtiStore: options.jtiStore,
  });
}
