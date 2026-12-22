import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { layerViolations } from './layer-rules.mjs';

const broken = [
  ['domain imports a use case', 'domain/ledger/a.ts', "import { x } from '../../usecases/quota/b';", /domain must not import usecases/],
  ['a use case imports an adapter type', 'usecases/quota/a.ts', "import type { X } from '../../adapters/http/b';", /usecases must not import adapters/],
  ['an adapter re-exports infra', 'adapters/http/a.ts', "export * from '../../infra/storeFactory';", /adapters must not import infra/],
  ['an adapter loads infra later', 'adapters/http/a.ts', "const x = await import('../../infra/b');", /adapters must not import infra/],
  ['domain/shared imports another domain module', 'domain/shared/a.ts', "import { x } from '../ledger/b';", /domain\/shared must not import other/],
  ['domain imports node:fs', 'domain/ledger/a.ts', "import fs from 'node:fs';", /domain must not import Node built-ins/],
  ['a use case imports a built-in without the prefix', 'usecases/quota/a.ts', "import { readFile } from 'fs/promises';", /usecases must not import Node built-ins/],
  ['a use case imports the Temporal SDK', 'usecases/quota/a.ts', "import type { X } from '@temporalio/common';", /usecases must not import the Temporal SDK/],
  ['a use case reads process.env', 'usecases/quota/a.ts', 'const x = process.env.HOME;', /usecases must not read process\.env/],
  ['a Node adapter imports the workflow SDK', 'adapters/http/a.ts', "import { sleep } from '@temporalio/workflow';", /only adapters\/temporal-workflow may import/],
  ['the workflow adapter imports a built-in', 'adapters/temporal-workflow/a.ts', "import { join } from 'node:path';", /temporal-workflow must not import Node built-ins/],
  ['the workflow adapter imports another adapter', 'adapters/temporal-workflow/a.ts', "import { x } from '../http/b';", /temporal-workflow must not import other adapters/],
  ['a file is in no layer', 'helpers/a.ts', '', /outside the layers/],
];

for (const [name, path, code, expected] of broken) {
  test(`reports when ${name}`, () => {
    // Line 1 is not a violation, so that the line number is checked too.
    const found = layerViolations(path, code && `const first = 1;\n${code}`);
    assert.equal(found.length, 1);
    assert.match(found[0].message, expected);
    assert.equal(found[0].line, code ? 2 : 1);
  });
}

test('reports an import that spans lines', () => {
  const source = "import {\n  a,\n  b,\n} from '../../adapters/http/b';";
  assert.deepEqual(
    layerViolations('domain/ledger/a.ts', source).map(({ line }) => line),
    [4],
  );
});

test('allows the documented directions and ignores comments', () => {
  const allowed = [
    ['domain/ledger/a.ts', "import { x } from '../shared/b';\nimport { y } from './c';"],
    ['usecases/quota/a.ts', "import { x } from '../../domain/shared/b';\nimport type { Y } from '../ports/c';"],
    ['adapters/http/a.ts', "import { createServer } from 'node:http';\nimport { x } from '../mcp/b';\nconst y = process.env.Y;"],
    ['adapters/temporal-workflow/a.ts', "import { sleep } from '@temporalio/workflow';\nimport { x } from './b';"],
    ['infra/a.ts', "import { Worker } from '@temporalio/worker';\nimport { x } from '../adapters/http/b';"],
    ['domain/ledger/a.ts', "// import fs from 'node:fs';\n/**\n * process.env.HOME\n * import x from '../../infra/b';\n */\nconst url = 'https://example.com';"],
  ];
  for (const [path, source] of allowed) assert.deepEqual(layerViolations(path, source), [], path);
});
