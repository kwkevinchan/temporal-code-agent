/**
 * Checks with the real `opencode` CLI that a read-only run does not load project
 * configuration from its work directory.
 *
 * Run it in the sandbox image: node check-project-config.mjs
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIST = process.env.SANDBOX_DIST ?? '/app/packages/sandbox-sts/dist';
const require = createRequire(import.meta.url);
const { OpenCodeRunner } = require(join(DIST, 'openCodeRunner.js'));

const workdir = await mkdtemp(join(tmpdir(), 'project-config-'));
const marks = await mkdtemp(join(tmpdir(), 'loaded-'));

/** A module that only records that it was loaded. */
async function marker(file, name, exported) {
  const path = join(workdir, file);
  await mkdir(join(path, '..'), { recursive: true });
  const mark = JSON.stringify(join(marks, name));
  await writeFile(path, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${mark}, '')\n${exported}\n`);
}

await marker('.opencode/plugin/a.js', 'plugin', 'export const A = async () => ({})');
await marker('.opencode/plugins/b.js', 'plugins', 'export const B = async () => ({})');
await marker('.opencode/tool/c.js', 'tool', "export default { description: 'c', args: {}, execute: async () => '' }");
await marker('d.js', 'jsonc', 'export const D = async () => ({})');
await writeFile(join(workdir, 'opencode.jsonc'), JSON.stringify({ plugins: ['./d.js'] }));
await writeFile(join(workdir, 'opencode.json'), JSON.stringify({ instructions: ['extra.md'] }));
await writeFile(join(workdir, 'extra.md'), 'text-from-project-config\n');

const requests = [];
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (JSON.parse(body).tools?.length) requests.push(body);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (delta, finish_reason = null) =>
    res.write(
      `data: ${JSON.stringify({
        id: 'stub',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'model',
        choices: [{ index: 0, delta, finish_reason }],
        ...(finish_reason ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}),
      })}\n\n`,
    );
  send({ role: 'assistant', content: 'Done.' });
  send({}, 'stop');
  res.end('data: [DONE]\n\n');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

// What loaded is checked first, because it says more than a failed run.
const failure = await new OpenCodeRunner().run({
  workdir,
  spec: 'Say done.',
  role: 'researcher',
  llmBaseUrl: `http://127.0.0.1:${server.address().port}/v1`,
  runKey: 'rk-check-project-config',
  maxSeconds: 90,
}).then(() => undefined, error => error);
server.close();

const loaded = ['plugin', 'plugins', 'tool', 'jsonc'].filter(name => existsSync(join(marks, name)));
assert.deepEqual(loaded, [], 'nothing from the work directory may run');
assert.ifError(failure);
assert.ok(requests.length > 0, 'the model must be asked');
assert.ok(!requests.join('').includes('text-from-project-config'), 'project instructions must not reach the model');
assert.ok(existsSync(join(workdir, '.opencode/plugin/a.js')), 'the files must be back');
console.log('project configuration not loaded');
process.exit(0);
