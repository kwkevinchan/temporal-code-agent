import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { runProc } from './proc';

test('timeout kills the process group', { timeout: 8_000 }, async () => {
  let pids: number[] = [];
  try {
    const started = Date.now();
    const result = await runProc({
      command: 'sh',
      args: ['-c', 'echo $$; sleep 30 & echo $!; wait'],
      timeoutMs: 400,
      maxStdout: 200,
    });
    assert.equal(result.timedOut, true);
    assert.ok(Date.now() - started < 5_000, 'timeout should not wait for sleep 30');
    pids = result.stdout
      .trim()
      .split('\n')
      .map(line => Number(line.trim()))
      .filter(pid => Number.isInteger(pid) && pid > 1);
    assert.equal(pids.length, 2, `expected shell and grandchild pids, got ${JSON.stringify(result.stdout)}`);
    await new Promise(resolve => setTimeout(resolve, 300));
    for (const pid of pids) {
      assert.throws(
        () => process.kill(pid, 0),
        (error: NodeJS.ErrnoException) => error.code === 'ESRCH',
        `pid ${pid} survived the process-group kill`,
      );
    }
  } finally {
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }
});
