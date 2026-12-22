import { ApplicationFailure } from '@temporalio/activity';
import { readFile } from 'node:fs/promises';
import type {
  PatchRef,
  RunAgentInput,
  SnapshotWorkspaceInput,
  WorkspaceActivityLease,
} from '@temporal-code-agent/core/config';
import { truncateHeadTail } from '@temporal-code-agent/core/truncate';

const bearer = (runKey: string | undefined) => ({ authorization: `Bearer ${runKey ?? ''}` });

/** Base URL of the orchestrator proxy without the OpenAI-compatible `/v1` suffix. */
export const orchestratorUrl = (llmBaseUrl: string) => llmBaseUrl.replace(/\/v1\/?$/, '');

export function getWithRunKey(url: string, runKey: string | undefined, timeoutMs?: number): Promise<Response> {
  return fetch(url, {
    headers: bearer(runKey),
    ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
}

export async function uploadPatchFile(
  input: Pick<RunAgentInput, 'llmBaseUrl' | 'runKey'>,
  patch: { filePath: string; bytes: number; sha256: string },
): Promise<PatchRef> {
  const response = await fetch(`${orchestratorUrl(input.llmBaseUrl)}/patches`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', ...bearer(input.runKey) },
    body: await readFile(patch.filePath),
  });
  if (!response.ok) {
    throw new Error(
      `patch upload failed: ${response.status} ${truncateHeadTail((await response.text()).trim(), 300)}`,
    );
  }
  const ref = (await response.json()) as PatchRef;
  if (ref.bytes !== patch.bytes || ref.sha256 !== patch.sha256) {
    throw new Error('uploaded patch metadata mismatch');
  }
  return ref;
}

/** Reads `{ error: { code, message } }`, or falls back to the raw response text. */
function parseErrorBody(rawText: string): { code?: string; message: string } {
  try {
    const { error } = JSON.parse(rawText) as { error?: { code?: unknown; message?: unknown } };
    return {
      ...(typeof error?.code === 'string' ? { code: error.code } : {}),
      message: typeof error?.message === 'string' ? error.message : rawText,
    };
  } catch {
    return { message: rawText };
  }
}

export async function uploadSnapshotArchive(input: SnapshotWorkspaceInput, archive: Buffer): Promise<PatchRef> {
  const response = await fetch(input.snapshotUploadUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/gzip',
      ...bearer(input.runKey),
      'x-workspace-lease-id': input.leaseId,
    },
    body: new Uint8Array(archive),
  });
  if (response.ok) return (await response.json()) as PatchRef;

  const { code, message } = parseErrorBody((await response.text()).trim());
  if (response.status === 413 || code === 'snapshot_too_large') {
    throw ApplicationFailure.nonRetryable(
      truncateHeadTail(message || 'workspace snapshot exceeds size limit', 300),
      'snapshot_too_large',
    );
  }
  if (code?.startsWith('workspace_')) {
    throw ApplicationFailure.nonRetryable(truncateHeadTail(message, 300), code);
  }
  throw new Error(`workspace snapshot upload failed: ${response.status} ${truncateHeadTail(message, 300)}`);
}

/** Renews the workspace lease on a timer while an activity runs. Returns the stop function. */
export function startLeaseHeartbeat(lease: WorkspaceActivityLease | undefined, defaultIntervalMs: number): () => void {
  if (!lease?.heartbeatUrl || !lease.leaseId || !lease.runKey) return () => {};
  const controller = new AbortController();
  const timer = setInterval(() => {
    void fetch(lease.heartbeatUrl, {
      method: 'POST',
      headers: { ...bearer(lease.runKey), 'x-workspace-lease-id': lease.leaseId },
      signal: controller.signal,
    }).catch(() => {});
  }, Math.max(50, lease.intervalMs || defaultIntervalMs));
  timer.unref();
  return () => {
    clearInterval(timer);
    controller.abort();
  };
}
