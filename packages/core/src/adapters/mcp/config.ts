import { readFileSync } from 'node:fs';
import { isRecord } from '../../domain/shared/record';
import { DEFAULT_GRANT_ACTION } from '../../usecases/ports/grantVerifier';
import { tokenExchangeEnabled } from '../token-exchange/tokenExchangeService';
import { UNLIMITED } from '../../domain/delegation/types';
import { authNeedsUser, type McpAuthConfig } from './upstreamAuth';
import {
  DEFAULT_MCP_LIMITS,
  MCP_LIMIT_CEILINGS,
  UNLIMITED_LIMIT_KEYS,
  UPSTREAM_NAME_RE,
  type McpLimits,
} from './limits';

const LIMIT_KEYS = ['maxCallsPerRun', 'maxResponseBytes', 'maxRunBytes', 'timeoutMs'] as const;
const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TOKEN_ENV_RE = /^[A-Z_][A-Z0-9_]*$/;

/** `off` hides write tools. `per-call` lists them and requires one approval per call. */
export type WriteApprovalMode = 'off' | 'per-call';

export type McpUpstreamConfig = {
  name: string;
  url: string;
  tools: string[];
  writeTools: string[];
  /** Default `off`. Unknown values are rejected at startup. */
  writeApproval: WriteApprovalMode;
  limits: McpLimits;
  auth: McpAuthConfig;
};

/**
 * Which configured upstreams a run may call. This comes from orchestrator
 * config, not from the grant: grant claims are a fixed set of strings in the
 * grant library, and adding one would need a new release of that library.
 *
 * - Runs with a verified grant: `byAction[<grant action>]` when present, else
 *   `default`. The grant verifier only accepts grants for its configured action
 *   (`DEFAULT_GRANT_ACTION`), so that is the action of every verified run.
 * - Runs without a verified grant: `unverified`, which defaults to none and may
 *   only name upstreams whose auth does not act as a user (`static`, `none`).
 *
 * The run trigger (see runContext.ts) is separate and only decides whether
 * user-identity auth such as `token-exchange` may be used.
 */
export type McpAccessConfig = {
  default: string[] | 'all';
  byAction?: Record<string, string[] | 'all'>;
  unverified: string[];
};

export type McpGatewayConfig = {
  upstreams: McpUpstreamConfig[];
  access: McpAccessConfig;
  limits: McpLimits;
};

export type McpRuntime = {
  config: McpGatewayConfig;
  /** Absolute URL sandboxes use for `/mcp`. */
  publicUrl: string;
};

export type LoadedMcpConfig = {
  config: McpGatewayConfig;
  warnings: string[];
};

/** Gateway with no upstreams. Used when repository access is on and no MCP config is set. */
export function emptyMcpGatewayConfig(): McpGatewayConfig {
  return {
    upstreams: [],
    access: { default: 'all', unverified: [] },
    limits: { ...DEFAULT_MCP_LIMITS },
  };
}

function fail(message: string): never {
  throw new Error(message);
}

function asObject(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) fail(`${path} must be a JSON object`);
  return value;
}

function rejectUnknown(obj: Record<string, unknown>, allowed: readonly string[], path: string) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(`${path}: unknown field "${key}"`);
  }
}

function parseLimits(value: unknown, base: McpLimits, path: string): McpLimits {
  if (value === undefined) return { ...base };
  const obj = asObject(value, path);
  rejectUnknown(obj, LIMIT_KEYS, path);
  const out: McpLimits = { ...base };
  for (const key of LIMIT_KEYS) {
    if (obj[key] === undefined) continue;
    const parsed = obj[key];
    const ceiling = MCP_LIMIT_CEILINGS[key];
    const canBeUnlimited = UNLIMITED_LIMIT_KEYS.includes(key);
    if (canBeUnlimited && parsed === UNLIMITED) {
      out[key] = Number.MAX_SAFE_INTEGER;
      continue;
    }
    if (typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed <= 0 || parsed > ceiling) {
      fail(`${path}.${key} must be a positive integer up to ${ceiling}${canBeUnlimited ? ` or "${UNLIMITED}"` : ''}`);
    }
    out[key] = parsed;
  }
  return out;
}

/** Rejects an entry that is listed more than once. */
function parseUniqueList(list: unknown[], path: string, parseEntry: (entry: unknown) => string): string[] {
  const names = new Set<string>();
  for (const entry of list) {
    const name = parseEntry(entry);
    if (names.has(name)) fail(`${path} lists "${name}" more than once`);
    names.add(name);
  }
  return [...names];
}

function parseToolList(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) fail(`${path} must be an array of tool names`);
  return parseUniqueList(value, path, entry => {
    if (typeof entry !== 'string' || !TOOL_NAME_RE.test(entry) || entry.includes('__')) {
      fail(`${path} entries must be tool names without "__" (got ${JSON.stringify(entry)})`);
    }
    return entry;
  });
}

function parseNameList(value: unknown, path: string, known: ReadonlySet<string>): string[] {
  if (!Array.isArray(value)) fail(`${path} must be an array of upstream names or "all"`);
  return parseUniqueList(value, path, entry => {
    if (typeof entry !== 'string' || !UPSTREAM_NAME_RE.test(entry)) {
      fail(`${path} has invalid upstream name ${JSON.stringify(entry)}`);
    }
    if (!known.has(entry)) fail(`${path} names "${entry}", which is not a configured upstream`);
    return entry;
  });
}

function parseHttpUrl(value: unknown, path: string): string {
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : undefined;
  if (url?.protocol !== 'http:' && url?.protocol !== 'https:') fail(`${path} must be an http(s) URL`);
  if (url.username || url.password) fail(`${path} must not include credentials`);
  return url.toString();
}

function parseAccessList(value: unknown, path: string, known: ReadonlySet<string>): string[] | 'all' {
  if (value === 'all') return 'all';
  return parseNameList(value, path, known);
}

function parseAuth(value: unknown, path: string, env: NodeJS.ProcessEnv): McpAuthConfig {
  const obj = asObject(value, path);
  const type = obj.type;
  if (type === 'token-exchange') {
    rejectUnknown(obj, ['type', 'audience', 'scope', 'twoStageExchange', 'backstageAuthUrl'], path);
    if (typeof obj.audience !== 'string' || !obj.audience.trim()) fail(`${path}.audience is required`);
    if (obj.scope !== undefined && typeof obj.scope !== 'string') fail(`${path}.scope must be a string`);
    if (obj.twoStageExchange !== undefined && typeof obj.twoStageExchange !== 'boolean') {
      fail(`${path}.twoStageExchange must be a boolean`);
    }
    if (obj.backstageAuthUrl !== undefined && obj.twoStageExchange !== true) {
      fail(`${path}.backstageAuthUrl requires twoStageExchange: true`);
    }
    const backstageAuthUrl =
      obj.backstageAuthUrl === undefined ? undefined : parseHttpUrl(obj.backstageAuthUrl, `${path}.backstageAuthUrl`);
    return {
      type: 'token-exchange',
      audience: obj.audience,
      ...(obj.scope ? { scope: obj.scope } : {}),
      ...(obj.twoStageExchange !== undefined ? { twoStageExchange: obj.twoStageExchange } : {}),
      ...(backstageAuthUrl ? { backstageAuthUrl } : {}),
    };
  }
  if (type === 'none') {
    rejectUnknown(obj, ['type'], path);
    return { type: 'none' };
  }
  if (type === 'static') {
    rejectUnknown(obj, ['type', 'tokenEnv'], path);
    const tokenEnv = obj.tokenEnv;
    if (typeof tokenEnv !== 'string' || !TOKEN_ENV_RE.test(tokenEnv)) {
      fail(`${path}.tokenEnv must be an environment variable name`);
    }
    const token = env[tokenEnv];
    if (typeof token !== 'string' || token.trim() === '') {
      fail(`${path}.tokenEnv ${tokenEnv} is not set`);
    }
    return { type: 'static', tokenEnv };
  }
  fail(`${path}: auth type ${JSON.stringify(type)} is not supported`);
}

function parseUpstream(
  value: unknown,
  index: number,
  limits: McpLimits,
  env: NodeJS.ProcessEnv,
): McpUpstreamConfig {
  const path = `upstreams[${index}]`;
  const obj = asObject(value, path);
  rejectUnknown(obj, ['name', 'url', 'tools', 'writeTools', 'writeApproval', 'limits', 'auth'], path);
  if (typeof obj.name !== 'string' || !UPSTREAM_NAME_RE.test(obj.name)) {
    fail(`${path}.name must match ${UPSTREAM_NAME_RE}`);
  }
  const url = parseHttpUrl(obj.url, `${path}.url`);
  const tools = parseToolList(obj.tools, `${path}.tools`);
  const writeTools = obj.writeTools === undefined ? [] : parseToolList(obj.writeTools, `${path}.writeTools`);
  const writeApproval = parseWriteApproval(obj.writeApproval, path);
  if (obj.auth === undefined) fail(`${path}.auth is required`);
  return {
    name: obj.name,
    url,
    tools,
    writeTools,
    writeApproval,
    limits: parseLimits(obj.limits, limits, `${path}.limits`),
    auth: parseAuth(obj.auth, `${path}.auth`, env),
  };
}

function parseWriteApproval(value: unknown, path: string): 'off' | 'per-call' {
  if (value === undefined) return 'off';
  if (value === 'off' || value === 'per-call') return value;
  fail(`${path}.writeApproval must be "off" or "per-call"`);
}

function parseAccess(
  value: unknown,
  upstreams: readonly McpUpstreamConfig[],
  names: ReadonlySet<string>,
): McpAccessConfig {
  if (value === undefined) return { default: 'all', unverified: [] };
  const obj = asObject(value, 'access');
  rejectUnknown(obj, ['default', 'byAction', 'unverified'], 'access');
  if (obj.default === undefined) fail('access.default is required');
  const defaults = parseAccessList(obj.default, 'access.default', names);
  const unverified = obj.unverified === undefined ? [] : parseNameList(obj.unverified, 'access.unverified', names);
  const needsUser = upstreams.find(({ name, auth }) => unverified.includes(name) && authNeedsUser(auth));
  if (needsUser) {
    fail(
      `access.unverified names "${needsUser.name}", whose auth type ${needsUser.auth.type} needs a user identity that runs without a verified grant do not have`,
    );
  }
  if (obj.byAction === undefined) return { default: defaults, unverified };
  const byAction: NonNullable<McpAccessConfig['byAction']> = {};
  for (const [action, list] of Object.entries(asObject(obj.byAction, 'access.byAction'))) {
    if (!action.trim()) fail('access.byAction has an empty action name');
    byAction[action] = parseAccessList(list, `access.byAction.${action}`, names);
  }
  return { default: defaults, unverified, byAction };
}

/** Strict parse of the upstream document. `env` is read for static token presence only. */
export function parseMcpGatewayConfig(value: unknown, env: NodeJS.ProcessEnv = process.env): LoadedMcpConfig {
  const root = asObject(value, 'mcp config');
  rejectUnknown(root, ['upstreams', 'access', 'limits'], 'mcp config');
  if (!Array.isArray(root.upstreams)) fail('mcp config.upstreams must be an array');
  const limits = parseLimits(root.limits, DEFAULT_MCP_LIMITS, 'limits');
  const upstreams = root.upstreams.map((entry, index) => parseUpstream(entry, index, limits, env));
  const names = new Set<string>();
  for (const { name } of upstreams) {
    if (names.has(name)) fail(`upstreams name "${name}" is duplicated`);
    names.add(name);
  }

  // With the master switch off, a token-exchange upstream is a configuration error, not a warning.
  const exchangeUpstreams = upstreams.filter(upstream => upstream.auth.type === 'token-exchange');
  const exchangeOn = tokenExchangeEnabled(env); // also rejects an invalid value
  if (exchangeUpstreams.length > 0 && !exchangeOn) {
    fail(
      `upstream ${exchangeUpstreams.map(({ name }) => `"${name}"`).join(', ')} uses auth type token-exchange, but token exchange is disabled. ` +
        'Set TOKEN_EXCHANGE_ENABLED=true (Helm: tokenExchange.enabled) first, or use auth type static or none.',
    );
  }
  return { config: { upstreams, access: parseAccess(root.access, upstreams, names), limits }, warnings: [] };
}

/**
 * Load upstreams from `MCP_UPSTREAMS_FILE` (a path) or `MCP_UPSTREAMS` (inline JSON).
 * When both are unset the gateway is disabled. When both are set, fail.
 */
export function loadMcpGatewayConfig(env: NodeJS.ProcessEnv = process.env): LoadedMcpConfig | undefined {
  const file = env.MCP_UPSTREAMS_FILE?.trim();
  const inline = env.MCP_UPSTREAMS?.trim();
  if (!file && !inline) return undefined;
  if (file && inline) fail('Set only one of MCP_UPSTREAMS_FILE or MCP_UPSTREAMS');
  let raw = inline ?? '';
  if (file) {
    try {
      raw = readFileSync(file, 'utf8');
    } catch (error) {
      fail(`MCP_UPSTREAMS_FILE ${file}: ${(error as Error).message}`);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail('MCP upstream config is not valid JSON');
  }
  return parseMcpGatewayConfig(parsed, env);
}

/** Upstream names a run may call, from `access` (see {@link McpAccessConfig}). */
export function resolveRunUpstreams(
  config: McpGatewayConfig,
  verified: boolean,
  action: string = DEFAULT_GRANT_ACTION,
): string[] {
  if (!verified) return [...config.access.unverified];
  const list = config.access.byAction?.[action] ?? config.access.default;
  return list === 'all' ? config.upstreams.map(upstream => upstream.name) : [...list];
}

/**
 * Upstreams in `names` the gateway can call (including both single-stage and
 * two-stage `token-exchange`).
 */
export function servableUpstreams(config: McpGatewayConfig, names: readonly string[]): string[] {
  return names.filter(name => config.upstreams.some(item => item.name === name));
}

/**
 * Sandbox-facing MCP URL. `MCP_PUBLIC_URL` wins. Otherwise replace a trailing
 * `/v1` on the LLM public URL (`http://orchestrator:8080/v1` -> `.../mcp`).
 */
export function deriveMcpPublicUrl(llmPublicUrl: string, override?: string): string {
  const explicit = override?.trim();
  if (explicit) return explicit.replace(/\/$/, '');
  const trimmed = llmPublicUrl.trim().replace(/\/$/, '');
  if (/\/v1$/.test(trimmed)) return trimmed.replace(/\/v1$/, '/mcp');
  fail('MCP_PUBLIC_URL is unset and LLM_PUBLIC_URL does not end with /v1');
}
