/**
 * Checks what the real `opencode` CLI sends to an OpenAI-compatible model:
 * - A signature that the model attaches to a tool call goes back with that call,
 *   in the same turn and after the session is resumed. Gemini rejects a request
 *   without it.
 * - `reasoning_effort` is sent only when `AGENT_REASONING_EFFORT` is set.
 *
 * Run it in the sandbox image: node check-tool-call-metadata.mjs
 */
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIST = process.env.SANDBOX_DIST ?? '/app/packages/sandbox-sts/dist';
const require = createRequire(import.meta.url);
const { OpenCodeRunner } = require(join(DIST, 'openCodeRunner.js'));

/** An OpenAI-compatible model that calls `read` twice in each turn, with one signature per call. */
async function startModel(file) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    // Requests without tools, such as the session title, are not part of the agent loop.
    const agentLoop = Boolean(request.tools?.length);
    if (agentLoop) requests.push(request);

    const turn = request.messages.filter(m => m.role === 'user').length;
    const lastUser = request.messages.findLastIndex(m => m.role === 'user');
    const step = request.messages.slice(lastUser).filter(m => m.role === 'tool').length + 1;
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
    if (agentLoop && step <= 2) {
      const id = `call_${turn}_${step}`;
      send({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id,
            type: 'function',
            function: { name: 'read', arguments: JSON.stringify({ filePath: file }) },
            extra_content: { google: { thought_signature: `signature-${id}` } },
          },
        ],
      });
      send({}, 'tool_calls');
    } else {
      send({ role: 'assistant', content: 'Done.' });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.close() };
}

/** Maps the ID of each tool call in a request to the signature sent with it. */
function signatures(request) {
  return Object.fromEntries(
    request.messages
      .flatMap(message => message.tool_calls ?? [])
      .map(call => [call.id, call.extra_content?.google?.thought_signature]),
  );
}

const signed = (...ids) => Object.fromEntries(ids.map(id => [id, `signature-${id}`]));

async function check(effort) {
  if (effort) process.env.AGENT_REASONING_EFFORT = effort;
  else delete process.env.AGENT_REASONING_EFFORT;

  const workdir = await mkdtemp(join(tmpdir(), 'tool-call-'));
  const file = join(workdir, 'note.txt');
  await writeFile(file, 'kept\n');
  const model = await startModel(file);
  const ask = (spec, sessionId) =>
    new OpenCodeRunner().run({
      workdir,
      spec,
      role: 'researcher',
      llmBaseUrl: model.url,
      runKey: 'rk-check',
      maxSeconds: 60,
      ...(sessionId ? { sessionId } : {}),
    });
  const { sessionId } = await ask('Read the note.');
  await ask('Read it again.', sessionId);
  model.close();

  assert.deepEqual(
    model.requests.map(signatures),
    [
      signed(),
      signed('call_1_1'),
      signed('call_1_1', 'call_1_2'),
      signed('call_1_1', 'call_1_2'),
      signed('call_1_1', 'call_1_2', 'call_2_1'),
      signed('call_1_1', 'call_1_2', 'call_2_1', 'call_2_2'),
    ],
    'each tool call must keep its signature',
  );
  for (const request of model.requests) {
    assert.equal(request.reasoning_effort, effort, 'reasoning_effort must match AGENT_REASONING_EFFORT');
  }
  console.log(`tool call signatures kept, reasoning_effort: ${effort ?? 'not sent'}`);
  return model.requests;
}

await check(undefined);
await check('low');
process.exit(0);
