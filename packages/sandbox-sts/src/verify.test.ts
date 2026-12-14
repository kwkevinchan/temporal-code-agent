import { strict as assert } from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveVerifyCwd, resolveVerifyPlan, runVerify, truncateVerifyOutput } from './verify';

test('truncateVerifyOutput keeps both head and tail within maxChars', () => {
  assert.equal(truncateVerifyOutput('short', 100), 'short');
  const long = `START_ERR_${'x'.repeat(2000)}_END_ERR`;
  const out = truncateVerifyOutput(long, 120);
  assert.ok(out.length <= 120);
  assert.ok(out.startsWith('START_ERR_'));
  assert.ok(out.endsWith('_END_ERR'));
  assert.match(out, /省略 \d+ 字/);
});

test('runVerify runs explicit commands, fails fast, and truncates long error output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-explicit-'));
  try {
    const ok = await runVerify({
      workspaceKey: 'w1',
      path: dir,
      commands: ['echo step-one', 'echo step-two'],
    });
    assert.equal(ok.passed, true);
    assert.equal(ok.steps.length, 2);
    assert.equal(ok.steps[0].output, 'step-one');

    const fail = await runVerify({
      workspaceKey: 'w1',
      path: dir,
      commands: [
        'echo ok-first',
        'node -e "console.error(\'HEAD_MARKER \' + \'z\'.repeat(4000) + \' TAIL_MARKER\'); process.exit(2)"',
        'echo should-not-run',
      ],
      maxOutputChars: 300,
    });
    assert.equal(fail.passed, false);
    assert.equal(fail.steps.length, 2, 'stops after first failing step');
    assert.equal(fail.steps[1].exitCode, 2);
    assert.ok(fail.failedCommand?.includes('HEAD_MARKER'));
    assert.ok((fail.errorOutput?.length ?? 0) <= 300);
    assert.ok(fail.errorOutput?.includes('HEAD_MARKER'));
    assert.ok(fail.errorOutput?.includes('TAIL_MARKER'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runVerify reads .code-agent.json and blocks escaping cwd', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-cfg-'));
  try {
    await mkdir(join(dir, 'sub'), { recursive: true });
    await writeFile(
      join(dir, '.code-agent.json'),
      JSON.stringify({ cwd: 'sub', verify: ['pwd'] }),
    );
    const res = await runVerify({ workspaceKey: 'w1', path: dir });
    assert.equal(res.passed, true);
    assert.equal(res.steps.length, 1);
    assert.ok(res.steps[0].output.endsWith('/sub'));

    assert.throws(() => resolveVerifyCwd(dir, '../outside'), /escapes repository root/);
    assert.throws(() => resolveVerifyCwd(dir, '/etc'), /must be relative/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runVerify auto-detects package.json scripts and skips cleanly when unconfigured', async () => {
  const emptyDir = mkdtempSync(join(tmpdir(), 'verify-empty-'));
  const pkgDir = mkdtempSync(join(tmpdir(), 'verify-pkg-'));
  try {
    const skipped = await runVerify({ workspaceKey: 'w1', path: emptyDir });
    assert.equal(skipped.passed, true);
    assert.equal(skipped.skipped, true);
    assert.deepEqual(skipped.steps, []);

    // Without package-lock.json (even without node_modules), npm install must NOT be added.
    await writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: 'sample',
        scripts: {
          typecheck: 'node -e "console.log(\'tc-ok\')"',
          test: 'node -e "console.log(\'test-ok\')"',
        },
      }),
    );
    const detected = await runVerify({ workspaceKey: 'w1', path: pkgDir });
    assert.equal(detected.passed, true);
    assert.deepEqual(
      detected.steps.map(s => s.command),
      ['npm run typecheck', 'npm test'],
    );

    // With package-lock.json and no node_modules, resolveVerifyPlan prepends `npm ci`.
    await writeFile(join(pkgDir, 'package-lock.json'), '{"lockfileVersion":3}\n');
    const withLock = await resolveVerifyPlan(pkgDir);
    assert.deepEqual(withLock.commands, [
      'npm ci --no-audit --no-fund',
      'npm run typecheck',
      'npm test',
    ]);
  } finally {
    await rm(emptyDir, { recursive: true, force: true });
    await rm(pkgDir, { recursive: true, force: true });
  }
});

test('runVerify does not spawn commands when AbortSignal is already aborted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-abort-'));
  try {
    const controller = new AbortController();
    controller.abort();
    const res = await runVerify(
      { workspaceKey: 'w1', path: dir, commands: ['touch should-not-exist'] },
      { signal: controller.signal },
    );
    assert.equal(res.passed, false);
    assert.equal(res.steps.length, 0);
    assert.equal(res.failedCommand, 'touch should-not-exist');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
