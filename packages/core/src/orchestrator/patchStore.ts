import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PatchRef } from '../domain/shared/constants';
import { parseMaxPatchBytes } from '../adapters/env-config/configEntry';

const PATCH_ID = /^patch-[a-f0-9]{32}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const SWEEP_INTERVAL_MS = 3600_000;
const DEFAULT_MAX_AGE_MS = 24 * 3600_000;

export function isPatchId(id: string): boolean {
  return PATCH_ID.test(id);
}

export function configuredMaxPatchBytes(env: NodeJS.ProcessEnv = process.env): number {
  return parseMaxPatchBytes(env.MAX_PATCH_BYTES);
}

export type PatchSaveOptions = {
  /** Overrides the default retention TTL for this entry (for example workspace snapshots). */
  ttlMs?: number;
  /** When true, allows arbitrary non-empty binary payloads without UTF-8 whitespace trimming checks. */
  binary?: boolean;
  /** Overrides the store-wide maxBytes limit for this entry (for example WORKSPACE_SNAPSHOT_MAX_BYTES). */
  maxBytes?: number;
};

export type PatchReadOptions = {
  /** Overrides the store-wide maxBytes validation bound when reading entries saved with a custom limit. */
  maxBytes?: number;
};

export function newPatchRef(data: Buffer, maxBytes: number, options: Pick<PatchSaveOptions, 'binary'> = {}): PatchRef {
  if (data.byteLength === 0 || (!options.binary && !data.toString('utf8').trim())) {
    throw new Error('empty patch');
  }
  if (data.byteLength > maxBytes) {
    throw new Error(`patch is larger than ${maxBytes} bytes`);
  }
  const sha256 = createHash('sha256').update(data).digest('hex');
  const id = `patch-${randomBytes(16).toString('hex')}`;
  return { id, bytes: data.byteLength, sha256 };
}

export function checkPatchRef(ref: PatchRef, maxBytes: number): void {
  if (!ref || typeof ref !== 'object') throw new Error('missing patchRef');
  if (!isPatchId(ref.id)) throw new Error(`invalid patch id: ${ref.id}`);
  if (!SHA256_HEX.test(ref.sha256)) throw new Error('invalid patch sha256');
  if (!Number.isInteger(ref.bytes) || ref.bytes <= 0) throw new Error('invalid patch byte length');
  if (ref.bytes > maxBytes) throw new Error(`patch is larger than ${maxBytes} bytes`);
}

export function verifyPatchBytes(data: Buffer, ref: PatchRef): void {
  if (data.byteLength !== ref.bytes) {
    throw new Error(`patch size mismatch: expected ${ref.bytes} bytes, got ${data.byteLength}`);
  }
  const actualSha256 = createHash('sha256').update(data).digest('hex');
  if (!timingSafeEqual(Buffer.from(actualSha256), Buffer.from(ref.sha256))) {
    throw new Error('patch sha256 mismatch');
  }
}

export type PatchStoreOptions = {
  dir?: string;
  maxBytes?: number;
  now?: () => number;
};

/**
 * Stores coder patches and workspace snapshots on the orchestrator's local disk
 * so payloads never enter Temporal workflow history. Workflows pass only `{ id, bytes, sha256 }`.
 */
export class PatchStore {
  readonly dir: string;
  readonly maxBytes: number;
  private readonly now: () => number;
  private readonly customExpiry = new Map<string, number>();
  private lastSweepAt = 0;

  constructor(options: PatchStoreOptions = {}) {
    this.dir = options.dir ?? join(process.env.ORCHESTRATOR_DIR ?? '/tmp/orchestrator', 'patches');
    this.maxBytes = options.maxBytes ?? configuredMaxPatchBytes();
    this.now = options.now ?? Date.now;
  }

  private filePath(id: string): string {
    if (!isPatchId(id)) throw new Error(`invalid patch id: ${id}`);
    return join(this.dir, `${id}.patch`);
  }

  async save(data: Buffer, options?: PatchSaveOptions): Promise<PatchRef> {
    const ref = newPatchRef(data, options?.maxBytes ?? this.maxBytes, options);
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.filePath(ref.id), data);
    if (options?.ttlMs !== undefined) {
      this.customExpiry.set(ref.id, this.now() + options.ttlMs);
    }
    if (this.now() - this.lastSweepAt > SWEEP_INTERVAL_MS) {
      this.lastSweepAt = this.now();
      this.sweep().catch(() => {});
    }
    return ref;
  }

  async readVerified(ref: PatchRef, options?: PatchReadOptions): Promise<Buffer> {
    checkPatchRef(ref, options?.maxBytes ?? this.maxBytes);
    const data = await readFile(this.filePath(ref.id));
    verifyPatchBytes(data, ref);
    return data;
  }

  async remove(id: string): Promise<void> {
    if (!isPatchId(id)) return;
    this.customExpiry.delete(id);
    await rm(this.filePath(id), { force: true });
  }

  /** Removes patch files older than `maxAgeMs` (or past per-entry expiry) left behind by failed or cancelled runs. */
  async sweep(maxAgeMs = DEFAULT_MAX_AGE_MS, now = this.now()): Promise<string[]> {
    const removed: string[] = [];
    for (const name of await readdir(this.dir).catch(() => [] as string[])) {
      if (!name.endsWith('.patch')) continue;
      const id = name.slice(0, -'.patch'.length);
      const customExp = this.customExpiry.get(id);
      const full = join(this.dir, name);
      if (customExp !== undefined) {
        if (customExp > now) continue;
        this.customExpiry.delete(id);
        await rm(full, { force: true });
        removed.push(name);
        continue;
      }
      const info = await stat(full).catch(() => undefined);
      if (!info || now - info.mtimeMs < maxAgeMs) continue;
      await rm(full, { force: true });
      removed.push(name);
    }
    return removed;
  }
}
