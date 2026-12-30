import type { SandboxHeartbeatReply, SandboxOutcome, SandboxTask } from '@temporal-code-agent/core/config';
import { truncateHeadTail } from '@temporal-code-agent/core/truncate';

/** Longer than one long poll of the orchestrator, which lasts up to 30 seconds. */
const POLL_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;

export class DispatchError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'DispatchError';
  }

  /** A refusal of this request. Sending it again changes nothing. */
  get final(): boolean {
    return this.status >= 400 && this.status < 500;
  }
}

export type DispatchClient = {
  poll(signal: AbortSignal): Promise<SandboxTask | undefined>;
  heartbeat(handle: string, details: unknown): Promise<SandboxHeartbeatReply>;
  report(handle: string, outcome: SandboxOutcome): Promise<void>;
};

/** The task routes of one shard on the orchestrator. */
export function createDispatchClient(options: {
  orchestratorUrl: string;
  shard: number;
  token: string;
}): DispatchClient {
  const base = `${options.orchestratorUrl.replace(/\/+$/, '')}/sandbox/${options.shard}`;

  async function post(route: string, body: unknown, signal: AbortSignal): Promise<Response> {
    const response = await fetch(`${base}/${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      const text = truncateHeadTail((await response.text()).trim(), 300);
      throw new DispatchError(response.status, `sandbox ${route} failed: ${response.status} ${text}`);
    }
    return response;
  }

  return {
    async poll(signal) {
      const response = await post('poll', {}, AbortSignal.any([signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]));
      return response.status === 204 ? undefined : ((await response.json()) as SandboxTask);
    },
    async heartbeat(handle, details) {
      const response = await post('heartbeat', { handle, details }, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
      return (await response.json()) as SandboxHeartbeatReply;
    },
    async report(handle, outcome) {
      const response = await post('result', { handle, ...outcome }, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
      await response.arrayBuffer();
    },
  };
}
