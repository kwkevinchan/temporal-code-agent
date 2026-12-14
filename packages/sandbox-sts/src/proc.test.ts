import { strict as assert } from 'node:assert';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runProc } from './proc';

test('timeout kills the process group', { timeout: 8_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'proc-timeout-'));
  const mark = join(dir, 'grandchild-alive');
  try {
    const started = Date.now();
    const result = await runProc({
      command: 'sh',
      args: ['-c', '(sleep 1; echo alive > "$MARK") & wait'],
      env: { ...process.env, MARK: mark },
      timeoutMs: 400,
      maxStdout: 200,
    });
    assert.equal(result.timedOut, true);
    assert.ok(Date.now() - started < 5_000, 'timeout should not wait for the grandchild');
    // Wait well past the grandchild's delay. Probing its pid would be unreliable:
    // a killed orphan can stay a zombie and still look alive.
    await new Promise(resolve => setTimeout(resolve, 1_500));
    const markerExists = await stat(mark).then(() => true, () => false);
    assert.equal(markerExists, false, 'grandchild survived the process-group kill and wrote the marker');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
