import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const packagesDir = join(here, '..', '..');

function readPkg(name) {
  return JSON.parse(readFileSync(join(packagesDir, name, 'package.json'), 'utf8'));
}

const EXPECTED_PUBLIC_EXPORTS = {
  '@temporal-code-agent/core': ['startOrchestrator'],
  '@temporal-code-agent/core/main': ['startOrchestrator'],
  '@temporal-code-agent/core/config': [
    'AGENT_BRANCH_RE',
    'AGENT_COMMITTER_EMAIL',
    'AGENT_COMMITTER_NAME',
    'BRANCH_RE',
    'DEFAULT_HUMAN_ANSWER_TIMEOUT_HOURS',
    'DEFAULT_LLM_OAUTH_REFRESH_SKEW_SECONDS',
    'DEFAULT_MAX_PATCH_BYTES',
    'DEFAULT_MAX_REVISIONS',
    'DEFAULT_MAX_VERIFY_ATTEMPTS',
    'DEFAULT_WAIT_TICK_MS',
    'GITHUB_TEMPLATE_PATHS',
    'GITLAB_TEMPLATE_DIR',
    'MAX_APPROVERS',
    'MAX_HUMAN_ANSWER_TIMEOUT_HOURS',
    'MAX_MEMORY_CANDIDATE_CHARS',
    'MAX_PR_BODY_CHARS',
    'MAX_PR_TEMPLATE_CHARS',
    'MAX_QUESTION_CHARS',
    'MAX_SPEC_CHARS',
    'MEMORY_BRANCH_RE',
    'MEMORY_CANDIDATE_REL',
    'MEMORY_COMMIT_TITLE',
    'MEMORY_FILE_NAME_RE',
    'MEMORY_STALE_DAYS',
    'ORCHESTRATOR_QUEUE',
    'PR_BODY_REL',
    'PR_TITLE_REL',
    'REPO_MEMORY_DIR',
    'REPO_RE',
    'SANDBOX_QUEUE_PREFIX',
    'isAgentBranch',
    'isMemoryBranch',
    'isRepoPath',
    'parseChangeTextEnv',
    'parseLlmConfig',
    'parseMaxPatchBytes',
    'parseSandboxShard',
    'parseSnapshotMaxBytes',
    'parseUpsertSearchAttributes',
    'repoMemoryEnabled',
    'sandboxQueue',
    'shortTitle',
    'wrapUntrusted',
  ],
  '@temporal-code-agent/core/sandboxAuth': ['MIN_SANDBOX_SECRET_CHARS', 'parseSandboxAuthSecret', 'sandboxToken'],
  '@temporal-code-agent/core/truncate': ['truncateHeadTail'],
  '@temporal-code-agent/core/provider': ['isSandboxUnavailableError'],
  '@temporal-code-agent/core/agentRunner': [],
  '@temporal-code-agent/core/codeAgent': [
    'ASK_HUMAN_WAIT_PATCH',
    'MAX_SANDBOX_RETRIES',
    'REPO_ACCESS_PATCH',
    'REPO_MEMORY_PATCH',
    'TOKEN_EXCHANGE_PATCH',
    'WRITE_APPROVAL_PATCH',
    'runCodeAgentWorkflow',
  ],
  '@temporal-code-agent/core/workflows': [
    'addStep',
    'appendMessage',
    'approveStep',
    'cancelQuotaRequest',
    'createCodeAgentWorkflow',
    'createDelegationWorkflow',
    'delegationStatus',
    'humanAnswer',
    'pendingQuestion',
    'pendingReauth',
    'quotaSlotGranted',
    'quotaState',
    'reauth',
    'releaseQuotaSlot',
    'requestQuotaSlot',
    'stopDelegation',
    'stopRun',
    'userQuotaWorkflow',
  ],
  '@temporal-code-agent/core/grant': [
    'DEFAULT_GRANT_ACTION',
    'DEFAULT_GRANT_AUDIENCE',
    'createDefaultGrantVerifier',
    'createGrantVerifierFromEnv',
    'withReplayProtection',
  ],
  '@temporal-code-agent/core/activities': ['orchestratorActivities'],
  '@temporal-code-agent/core/tokenExchange': [
    'AUTOMATIC_RUN_MESSAGE',
    'DEFAULT_REFRESH_INTERVAL_MS',
    'NOT_SUPPORTED_MESSAGE',
    'NO_USER_AUTH_MESSAGE',
    'REAUTH_MESSAGE',
    'TICKET_LIFETIME_SECONDS',
    'TOKEN_REFRESH_SKEW_SECONDS',
    'TOKEN_REQUEST_TIMEOUT_MS',
    'TokenExchangeService',
    'TokenRequestError',
    'isReauthMark',
    'loadCoreTokenExchangeConfig',
    'parseRefreshInterval',
    'ticketTriggerOf',
    'tokenExchangeEnabled',
  ],
  '@temporal-code-agent/core/ticket': [
    'TicketError',
    'decodeExchangeKey',
    'decryptTicket',
    'encryptTicket',
    'readJwtExp',
    'readJwtSub',
  ],
  '@temporal-code-agent/core/workspaceTypes': [
    'DEFAULT_WORKSPACE_IDLE_TTL_DAYS',
    'DEFAULT_WORKSPACE_LEASE_HEARTBEAT_MS',
    'DEFAULT_WORKSPACE_LEASE_TTL_MS',
    'DEFAULT_WORKSPACE_MAX_LIFETIME_DAYS',
    'DEFAULT_WORKSPACE_TOMBSTONE_DAYS',
    'WORKSPACE_ERROR_CODES',
    'WORKSPACE_ID_RE',
    'WORKSPACE_LEASE_ID_RE',
    'WorkspaceError',
    'hasWorkspaceErrorCode',
    'isWorkspaceError',
    'isWorkspaceId',
    'isWorkspaceLeaseId',
    'isWorkspaceLostError',
  ],
  '@temporal-code-agent/core/workspace': [
    'DEFAULT_WORKSPACE_IDLE_TTL_DAYS',
    'DEFAULT_WORKSPACE_LEASE_HEARTBEAT_MS',
    'DEFAULT_WORKSPACE_LEASE_TTL_MS',
    'DEFAULT_WORKSPACE_MAX_LIFETIME_DAYS',
    'DEFAULT_WORKSPACE_TOMBSTONE_DAYS',
    'WORKSPACE_ERROR_CODES',
    'WORKSPACE_ID_RE',
    'WORKSPACE_LEASE_ID_RE',
    'WorkspaceError',
    'WorkspaceService',
    'hasWorkspaceErrorCode',
    'isWorkspaceError',
    'isWorkspaceId',
    'isWorkspaceLeaseId',
    'isWorkspaceLostError',
    'parseWorkspaceConfig',
  ],
  '@temporal-code-agent/core/delegation': [
    'createChildWorkflowInvokeTarget',
    'runDelegationWorkflow',
  ],
  '@temporal-code-agent/core/delegationTypes': [
    'DEFAULT_APPROVAL_TIMEOUT_MS',
    'DEFAULT_CIRCUIT_BREAKER_THRESHOLD',
    'DEFAULT_MAX_CONCURRENT_PER_USER',
    'DEFAULT_MAX_EXECUTION_MS',
    'DEFAULT_MAX_STEPS',
    'DEFAULT_MAX_TOKENS',
    'DEFAULT_MAX_TOOL_CALLS',
    'DEFAULT_PLAN_TTL_MS',
    'DELEGATION_WORKFLOW_TYPE',
    'QUOTA_WORKFLOW_PREFIX',
    'UNLIMITED',
    'addStep',
    'appendMessage',
    'approveStep',
    'cancelQuotaRequest',
    'collectConfirmedWorkflowTargets',
    'delegationStatus',
    'isEntityDenied',
    'normalizeDelegationLimits',
    'quotaSlotGranted',
    'quotaState',
    'quotaWorkflowIdFor',
    'releaseQuotaSlot',
    'requestQuotaSlot',
    'resolvePlanExpiresAt',
    'stopDelegation',
    'validateStepDefinition',
  ],
  '@temporal-code-agent/core/userQuota': [
    'runUserQuotaWorkflow',
    'userQuotaWorkflow',
  ],
  '@temporal-code-agent/core/contractValidator': [
    'resolveContractOperation',
    'validateJsonSchema',
  ],
  '@temporal-code-agent/core/delegationActivities': [
    'DEFAULT_DELEGATION_RESULT_ACTION_ID',
    'DEFAULT_DELEGATION_RESULT_PLUGIN_ID',
    'DelegationStepRequestError',
    'INTERNAL_CHILD_GRANT_PREFIX',
    'RESULT_DELIVERY_TIMEOUT_MS',
    'createDelegationActivities',
    'createDelegationAddStepHandler',
    'createTemporalQuotaClient',
    'mintInternalChildGrant',
    'parseDelegationConfig',
    'resolveInternalGrantSecret',
    'verifyInternalChildGrant',
  ],
  '@temporal-code-agent/sandbox-sts': ['startSandboxWorker'],
  '@temporal-code-agent/sandbox-sts/main': ['startSandboxWorker'],
  '@temporal-code-agent/sandbox-sts/workflows': [
    'codeAgentWorkflow',
    'delegationWorkflow',
    'userQuotaWorkflow',
  ],
  '@temporal-code-agent/grant-backstage': ['BackstageGrantVerifier'],
  '@temporal-code-agent/auth-keycloak': [
    'ACCESS_TOKEN_TYPE',
    'KeycloakTokenExchangeAdapter',
    'TOKEN_EXCHANGE_GRANT',
    'createKeycloakTokenExchangeFromEnv',
    'loadKeycloakTokenExchangeConfig',
  ],
};

test('package.json exports map counts and main entrypoints match contract', () => {
  const corePkg = readPkg('core');
  const sandboxPkg = readPkg('sandbox-sts');
  const grantPkg = readPkg('grant-backstage');
  const authPkg = readPkg('auth-keycloak');

  assert.equal(Object.keys(corePkg.exports).length, 20);
  assert.equal(Object.keys(sandboxPkg.exports).length, 3);
  assert.equal(grantPkg.main, 'dist/index.js');
  assert.equal(authPkg.main, 'dist/index.js');
});

test('all 25 public entrypoints expose the exact expected runtime export keys', () => {
  const entries = Object.entries(EXPECTED_PUBLIC_EXPORTS);
  assert.equal(entries.length, 25);

  for (const [specifier, expectedKeys] of entries) {
    const mod = require(specifier);
    assert.deepEqual(
      Object.keys(mod).sort(),
      expectedKeys,
      `runtime exports mismatch for ${specifier}`,
    );
  }
});
