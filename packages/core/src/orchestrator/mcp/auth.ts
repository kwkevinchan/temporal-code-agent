/**
 * One upstream's caller identity. `headers` receives the run context so a
 * later token-exchange provider can use runId and initiator. `static` and
 * `none` do not.
 * `secrets` is for redaction only. Never log it.
 */
export type McpRunAuthContext = {
  runId: string;
  initiator: string | null;
  verified: boolean;
};

export interface UpstreamAuthProvider {
  readonly type: 'static' | 'none';
  headers(ctx: McpRunAuthContext): Record<string, string>;
  secrets(): readonly string[];
}

export type StaticAuthConfig = { type: 'static'; tokenEnv: string };
export type NoneAuthConfig = { type: 'none' };
export type McpAuthConfig = StaticAuthConfig | NoneAuthConfig;

export function createAuthProvider(auth: McpAuthConfig, env: NodeJS.ProcessEnv): UpstreamAuthProvider {
  if (auth.type === 'none') {
    return {
      type: 'none',
      headers: () => ({}),
      secrets: () => [],
    };
  }
  const token = env[auth.tokenEnv] ?? '';
  if (!token.trim()) {
    throw new Error(`MCP auth tokenEnv ${auth.tokenEnv} is empty`);
  }
  return {
    type: 'static',
    headers: () => ({ Authorization: `Bearer ${token}` }),
    secrets: () => [token],
  };
}
