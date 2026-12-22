/**
 * Checks that an OpenCode session survives a move to another sandbox, with the
 * real `opencode` CLI and a stub model. Run each step in its own container of
 * the sandbox image, so that only the archive is shared:
 *
 *   node check-session-restore.mjs save <archive>
 *   node check-session-restore.mjs restore <archive>
 */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIST = process.env.SANDBOX_DIST ?? '/app/packages/sandbox-sts/dist';
const require = createRequire(import.meta.url);
const { OpenCodeRunner } = require(join(DIST, 'openCodeRunner.js'));
const { packWorkspaceSnapshot, restoreWorkspaceSnapshot } = require(join(DIST, 'snapshot.js'));

const CODEWORD = 'heron';

/** An OpenAI-compatible model that gives `answer(requestText)` and keeps the requests. */
async function startModel(answer) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(body);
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
    send({ role: 'assistant', content: answer(body) });
    send({}, 'stop');
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.close() };
}

async function ask(model, workdir, spec, sessionId) {
  return new OpenCodeRunner().run({
    workdir,
    spec,
    role: 'researcher',
    llmBaseUrl: model.url,
    runKey: 'rk-check',
    maxSeconds: 90,
    ...(sessionId ? { sessionId } : {}),
  });
}

async function save(archive) {
  const workdir = join(tmpdir(), 'sandbox-a', 'workspace');
  await mkdir(workdir, { recursive: true });
  await writeFile(join(workdir, 'note.txt'), 'kept\n');
  const model = await startModel(() => 'Noted.');
  const { sessionId } = await ask(model, workdir, `The codeword is ${CODEWORD}.`);
  model.close();
  assert.ok(sessionId, 'the agent run must return a session ID');
  const packed = await packWorkspaceSnapshot({ workdir, sessionId });
  await writeFile(archive, packed.archive);
  console.log(`saved ${sessionId}: ${packed.envelope.opencodeSession.exportJson.length} characters`);
}

async function restore(archive) {
  const workdir = join(tmpdir(), 'sandbox-b', 'other', 'path');
  const restored = await restoreWorkspaceSnapshot({ workdir, archive: await readFile(archive) });
  assert.equal(await readFile(join(workdir, 'note.txt'), 'utf8'), 'kept\n');

  const model = await startModel(request => (request.includes(CODEWORD) ? CODEWORD : 'unknown'));
  const { summary, sessionId } = await ask(model, workdir, 'What was the word?', restored.opencodeSessionId);
  model.close();
  assert.equal(sessionId, restored.opencodeSessionId, 'the run must continue the restored session');
  assert.equal(summary, CODEWORD, 'the model must receive the earlier conversation');
  const last = model.requests.at(-1);
  assert.ok(last.includes(workdir), 'the agent must work in the new directory');
  assert.ok(!last.includes('sandbox-a'), 'the agent must not work in the old directory');
  console.log(`restored ${sessionId}: the earlier conversation is available`);
}

const [step, archive] = process.argv.slice(2);
const steps = { save, restore };
if (!steps[step] || !archive) {
  console.error('usage: check-session-restore.mjs save|restore <archive>');
  process.exit(2);
}
await steps[step](archive);
process.exit(0);
