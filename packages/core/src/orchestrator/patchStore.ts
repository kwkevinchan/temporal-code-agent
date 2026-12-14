import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseMaxPatchBytes, type PatchRef } from '../config';

const PATCH_ID = /^patch-[a-f0-9]{32}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const SWEEP_INTERVAL_MS = 3600_000;
const DEFAULT_MAX_AGE_MS = 24 * 3600_000;

export function configuredMaxPatchBytes(env: NodeJS.ProcessEnv = process.env): number {
  return parseMaxPatchBytes(env.MAX_PATCH_BYTES);
}

export type PatchStoreOptions = {
  dir?: string;
  maxBytes?: number;
};

/**
 * Stores coder patches on the orchestrator's local disk so patch payloads
 * never enter Temporal workflow history. Workflows pass only `{ id, bytes, sha256 }`.
 */
export class PatchStore {
  readonly dir: string;
  readonly maxBytes: number;
  private lastSweepAt = 0;

  constructor(options: PatchStoreOptions = {}) {
    this.dir = options.dir ?? join(process.env.ORCHESTRATOR_DIR ?? '/tmp/orchestrator', 'patches');
    this.maxBytes = options.maxBytes ?? configuredMaxPatchBytes();
  }

  private filePath(id: string): string {
    if (!PATCH_ID.test(id)) throw new Error(`invalid patch id: ${id}`);
    return join(this.dir, `${id}.patch`);
  }

  async save(data: Buffer): Promise<PatchRef> {
    if (data.byteLength === 0 || !data.toString('utf8').trim()) {
      throw new Error('empty patch');
    }
    if (data.byteLength > this.maxBytes) {
      throw new Error(`patch is larger than ${this.maxBytes} bytes`);
    }
    const sha256 = createHash('sha256').update(data).digest('hex');
    const id = `patch-${randomBytes(16).toString('hex')}`;
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.filePath(id), data);
    if (Date.now() - this.lastSweepAt > SWEEP_INTERVAL_MS) {
      this.lastSweepAt = Date.now();
      this.sweep().catch(() => {});
    }
    return { id, bytes: data.byteLength, sha256 };
  }

  async readVerified(ref: PatchRef): Promise<Buffer> {
    if (!ref || typeof ref !== 'object') throw new Error('missing patchRef');
    if (!SHA256_HEX.test(ref.sha256)) throw new Error('invalid patch sha256');
    if (!Number.isInteger(ref.bytes) || ref.bytes <= 0) throw new Error('invalid patch byte length');
    if (ref.bytes > this.maxBytes) {
      throw new Error(`patch is larger than ${this.maxBytes} bytes`);
    }
    const data = await readFile(this.filePath(ref.id));
    if (data.byteLength !== ref.bytes) {
      throw new Error(`patch size mismatch: expected ${ref.bytes} bytes, got ${data.byteLength}`);
    }
    const actualSha256 = createHash('sha256').update(data).digest('hex');
    if (!timingSafeEqual(Buffer.from(actualSha256), Buffer.from(ref.sha256))) {
      throw new Error('patch sha256 mismatch');
    }
    return data;
  }

  async remove(id: string): Promise<void> {
    if (!PATCH_ID.test(id)) return;
    await rm(this.filePath(id), { force: true });
  }

  /** Removes patch files older than `maxAgeMs` left behind by failed or cancelled runs. */
  async sweep(maxAgeMs = DEFAULT_MAX_AGE_MS, now = Date.now()): Promise<string[]> {
    const removed: string[] = [];
    for (const name of await readdir(this.dir).catch(() => [] as string[])) {
      if (!name.endsWith('.patch')) continue;
      const full = join(this.dir, name);
      const info = await stat(full).catch(() => undefined);
      if (!info || now - info.mtimeMs < maxAgeMs) continue;
      await rm(full, { force: true });
      removed.push(name);
    }
    return removed;
  }
}
