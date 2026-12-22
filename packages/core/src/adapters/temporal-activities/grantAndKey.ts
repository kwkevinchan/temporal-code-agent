import { parseUpsertSearchAttributes } from '../env-config/configEntry';
import type {
  GrantVerifier,
  VerifiedGrant,
  VerifyGrantInput,
} from '../../usecases/ports/grantVerifier';

export type VerifyGrantActivityDeps = {
  grantVerifier: GrantVerifier;
  internalChildGrantPrefix: string;
  verifyInternalChildGrant: (args: VerifyGrantInput) => Promise<VerifiedGrant>;
  env?: NodeJS.ProcessEnv;
};

/**
 * Creates the `verifyGrant` Temporal activity handler, routing internal child
 * workflow grants to `verifyInternalChildGrant` and propagating
 * `UPSERT_SEARCH_ATTRIBUTES=false` when disabled.
 */
export function createVerifyGrantActivity(deps: VerifyGrantActivityDeps) {
  const env = deps.env ?? process.env;
  return async function verifyGrant(
    args: VerifyGrantInput,
  ): Promise<VerifiedGrant & { upsertSearchAttributes?: boolean }> {
    const result =
      typeof args.grant === 'string' && args.grant.startsWith(deps.internalChildGrantPrefix)
        ? await deps.verifyInternalChildGrant(args)
        : await deps.grantVerifier.verify(args);
    // Optional field on the activity result; the GrantVerifier contract is unchanged.
    // Omit when on (the default) so existing histories keep matching. Workflow code
    // cannot catch a failed upsert of an unregistered attribute, so operators turn
    // this off with UPSERT_SEARCH_ATTRIBUTES=false.
    if (!parseUpsertSearchAttributes(env.UPSERT_SEARCH_ATTRIBUTES)) {
      return { ...result, upsertSearchAttributes: false };
    }
    return result;
  };
}
