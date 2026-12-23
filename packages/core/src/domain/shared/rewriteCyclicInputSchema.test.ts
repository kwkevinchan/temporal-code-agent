import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecord } from './record';
import { rewriteCyclicInputSchema } from './rewriteCyclicInputSchema';

const fixtureDir = join(__dirname, '../../../test/fixtures/cyclic-tool-schemas');

function readFixture(name: string): unknown {
  return JSON.parse(readFileSync(join(fixtureDir, name), 'utf8'));
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function assertNoRefKeys(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) assertNoRefKeys(item);
    return;
  }
  if (!isRecord(value)) return;
  for (const key of Object.keys(value)) {
    assert.ok(key !== '$ref' && key !== '$defs' && key !== 'definitions', `unexpected key ${key}`);
    assertNoRefKeys(value[key]);
  }
}

test('reference tool schemas match the expected output and keep no refs', () => {
  for (const name of ['catalog', 'search']) {
    const input = readFixture(`${name}-input.json`);
    const expected = readFixture(`${name}-output.json`);
    const before = clone(input);
    const output = rewriteCyclicInputSchema(input);
    assert.deepEqual(output, expected);
    assert.deepEqual(input, before);
    assertNoRefKeys(output);
  }
});

test('a ref to the root becomes a placeholder for the input', () => {
  const input = { type: 'object', properties: { child: { $ref: '#' } } };
  assert.deepEqual(rewriteCyclicInputSchema(input), {
    type: 'object',
    properties: {
      child: {
        type: 'object',
        description: 'Nested value with the same structure as the input.',
      },
    },
  });
});

test('mutual definition refs inline until the cycle and drop $defs', () => {
  const input = {
    type: 'object',
    properties: { a: { $ref: '#/$defs/A' } },
    $defs: {
      A: { type: 'object', properties: { b: { $ref: '#/$defs/B' } } },
      B: { type: 'object', properties: { a: { $ref: '#/$defs/A' } } },
    },
  };
  assert.deepEqual(rewriteCyclicInputSchema(input), {
    type: 'object',
    properties: {
      a: {
        type: 'object',
        properties: {
          b: {
            type: 'object',
            properties: {
              a: {
                type: 'object',
                description: 'Nested value with the same structure as "a".',
              },
            },
          },
        },
      },
    },
  });
});

test('a root ref to a cyclic anyOf stays type object', () => {
  const input = {
    type: 'object',
    $ref: '#/definitions/N',
    definitions: {
      N: {
        anyOf: [
          { type: 'object', properties: { x: { type: 'string' } } },
          { $ref: '#/definitions/N' },
        ],
      },
    },
  };
  const output = rewriteCyclicInputSchema(input);
  assert.deepEqual(output, {
    type: 'object',
    anyOf: [
      { type: 'object', properties: { x: { type: 'string' } } },
      { type: 'object', description: 'Nested value with the same structure as the input.' },
    ],
  });
  assertNoRefKeys(output);
});

test('a property literally named a~1b is shown as a~1b', () => {
  const input = {
    type: 'object',
    properties: {
      'a~1b': {
        type: 'object',
        properties: { child: { $ref: '#/properties/a~01b' } },
      },
    },
  };
  assert.deepEqual(rewriteCyclicInputSchema(input), {
    type: 'object',
    properties: {
      'a~1b': {
        type: 'object',
        properties: {
          child: {
            type: 'object',
            description: 'Nested value with the same structure as "a~1b".',
          },
        },
      },
    },
  });
});

test('a property named a/b, reached by the pointer token a~1b, is shown as a/b', () => {
  const input = {
    type: 'object',
    properties: {
      'a/b': {
        type: 'object',
        properties: { child: { $ref: '#/properties/a~1b' } },
      },
    },
  };
  assert.deepEqual(rewriteCyclicInputSchema(input), {
    type: 'object',
    properties: {
      'a/b': {
        type: 'object',
        properties: {
          child: {
            type: 'object',
            description: 'Nested value with the same structure as "a/b".',
          },
        },
      },
    },
  });
});

test('schemas without a cycle are returned as the same object', () => {
  const plain = { type: 'object', properties: { q: { type: 'string' } } };
  assert.equal(rewriteCyclicInputSchema(plain), plain);

  const linked = {
    type: 'object',
    properties: { name: { $ref: '#/$defs/Name' } },
    $defs: { Name: { type: 'string', minLength: 1 } },
  };
  assert.equal(rewriteCyclicInputSchema(linked), linked);

  const hiddenCycle = {
    type: 'object',
    properties: { a: { type: 'string' } },
    $defs: { A: { properties: { x: { $ref: '#/$defs/A' } } } },
  };
  assert.equal(rewriteCyclicInputSchema(hiddenCycle), hiddenCycle);
});

test('fields named $ref, default and enum are schemas, and enum and default values are data', () => {
  const input = {
    type: 'object',
    properties: {
      $ref: { $ref: '#' },
      default: { $ref: '#/properties/default' },
      enum: { type: 'object', properties: { child: { $ref: '#/properties/enum' } } },
    },
    enum: [{ $ref: '#/keep-me' }],
    default: { $ref: '#/keep-me-too' },
  };
  const before = clone(input);
  assert.deepEqual(rewriteCyclicInputSchema(input), {
    type: 'object',
    properties: {
      $ref: { type: 'object', description: 'Nested value with the same structure as the input.' },
      default: { description: 'Nested value with the same structure as "default".' },
      enum: {
        type: 'object',
        properties: {
          child: { type: 'object', description: 'Nested value with the same structure as "enum".' },
        },
      },
    },
    enum: [{ $ref: '#/keep-me' }],
    default: { $ref: '#/keep-me-too' },
  });
  assert.deepEqual(input, before);
});

test('a sibling description leads an inlined ref and a placeholder', () => {
  const inlined = {
    type: 'object',
    properties: {
      child: { $ref: '#' },
      label: { $ref: '#/$defs/Label', description: 'Shown to the user.' },
    },
    $defs: { Label: { type: 'string', description: 'internal', minLength: 1 } },
  };
  assert.deepEqual(rewriteCyclicInputSchema(inlined), {
    type: 'object',
    properties: {
      child: { type: 'object', description: 'Nested value with the same structure as the input.' },
      label: { type: 'string', description: 'Shown to the user.', minLength: 1 },
    },
  });

  const placeholder = {
    type: 'object',
    properties: { child: { $ref: '#', description: 'A child.' } },
  };
  assert.deepEqual(rewriteCyclicInputSchema(placeholder), {
    type: 'object',
    properties: {
      child: {
        type: 'object',
        description: 'A child. Nested value with the same structure as the input.',
      },
    },
  });
});

test('a broken pointer and a missing pointer become the fixed placeholder', () => {
  assert.doesNotThrow(() => rewriteCyclicInputSchema({ $ref: '#/properties/%zz' }));
  assert.doesNotThrow(() => rewriteCyclicInputSchema({ $ref: '#/properties/missing' }));
  const input = {
    type: 'object',
    properties: {
      child: { $ref: '#' },
      broken: { $ref: '#/properties/%zz' },
      missing: { $ref: '#/does/not/exist' },
      noted: { $ref: '#/nope', description: 'See docs.' },
    },
  };
  const output = rewriteCyclicInputSchema(input) as {
    properties: { broken: { description: string }; missing: { description: string }; noted: { description: string } };
  };
  const fixed = 'Nested value. The description of the tool shows its structure.';
  assert.deepEqual(output.properties.broken, { description: fixed });
  assert.deepEqual(output.properties.missing, { description: fixed });
  assert.deepEqual(output.properties.noted, { description: `See docs. ${fixed}` });
});

test('a 25-level chain is not expanded, and a cycle falls back within a second', () => {
  const acyclic = chainSchema(false);
  const acyclicStarted = Date.now();
  assert.equal(rewriteCyclicInputSchema(acyclic), acyclic);
  assert.ok(Date.now() - acyclicStarted < 1000);

  const cyclic = chainSchema(true);
  const before = clone(cyclic);
  const cyclicStarted = Date.now();
  const output = rewriteCyclicInputSchema(cyclic);
  assert.ok(Date.now() - cyclicStarted < 1000);
  assert.deepEqual(output, {
    type: 'object',
    properties: {
      start: { description: 'Nested value. The description of the tool shows its structure.' },
    },
  });
  assertNoRefKeys(output);
  assert.deepEqual(cyclic, before);
});

test('an unexpected failure becomes an object schema', () => {
  const schema: Record<string, unknown> = { type: 'object' };
  Object.defineProperty(schema, 'properties', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  assert.deepEqual(rewriteCyclicInputSchema(schema), { type: 'object' });
});

function chainSchema(cycle: boolean): Record<string, unknown> {
  const defs: Record<string, unknown> = {};
  for (let level = 0; level < 25; level++) {
    const next = level < 24 ? `#/$defs/L${level + 1}` : cycle ? '#/$defs/L0' : undefined;
    defs[`L${level}`] =
      next === undefined
        ? { type: 'string' }
        : { type: 'object', properties: { a: { $ref: next }, b: { $ref: next } } };
  }
  return { type: 'object', properties: { start: { $ref: '#/$defs/L0' } }, $defs: defs };
}

/** Every level refers twice to the next one, and the last level refers back to the first. */
function unionChain(keyword: 'anyOf' | 'oneOf' | 'allOf', levels: number): Record<string, unknown> {
  const defs: Record<string, unknown> = {};
  for (let level = 0; level < levels; level++) {
    const next = `#/$defs/L${(level + 1) % levels}`;
    defs[`L${level}`] = { [keyword]: [{ $ref: next }, { $ref: next }] };
  }
  return defs;
}

/**
 * Every level offers two branches that meet again in the next level. Each branch
 * also refers to itself, and the last level refers back to all levels.
 */
function meetingBranches(levels: number): Record<string, unknown> {
  const defs: Record<string, unknown> = {};
  for (let level = 0; level < levels; level++) {
    const next = { $ref: `#/$defs/L${level + 1}` };
    defs[`L${level}`] = { anyOf: [{ $ref: `#/$defs/A${level}` }, { $ref: `#/$defs/B${level}` }] };
    defs[`A${level}`] = { anyOf: [next, { $ref: `#/$defs/A${level}` }] };
    defs[`B${level}`] = { anyOf: [next, { $ref: `#/$defs/B${level}` }] };
  }
  defs[`L${levels}`] = { anyOf: Object.keys(defs).map(name => ({ $ref: `#/$defs/${name}` })) };
  return defs;
}

for (const [name, defs] of [
  ['nested anyOf', unionChain('anyOf', 25)],
  ['nested oneOf', unionChain('oneOf', 25)],
  ['nested allOf', unionChain('allOf', 25)],
  ['branches that meet again', meetingBranches(25)],
] as const) {
  test(`25 levels of ${name} finish within a second`, () => {
    const input = { type: 'object', properties: { start: { $ref: '#/$defs/L0' } }, $defs: defs };
    const started = Date.now();
    const output = rewriteCyclicInputSchema(input);
    assert.ok(Date.now() - started < 1000);
    assertNoRefKeys(output);
  });
}

test('a placeholder has type object only when every value of its target is an object', () => {
  const self = { $ref: '#/properties/node' };
  const object = { type: 'object' };
  const text = { type: 'string' };
  for (const [node, expected] of [
    [{ anyOf: [object, self] }, true],
    [{ oneOf: [self, object] }, true],
    [{ anyOf: [object, text, self] }, false],
    [{ anyOf: [object, true, self] }, false],
    [{ allOf: [text, object, self] }, true],
    [{ allOf: [{}, self] }, false],
    [{ allOf: [{ anyOf: [object, text] }, { anyOf: [self, object] }] }, true],
    [{ anyOf: [object, self], oneOf: [text] }, false],
    [{ anyOf: [self, self] }, false],
    [{ anyOf: [object, { $ref: '#/missing' }, self] }, false],
  ] as const) {
    // `probe` is a second place that refers back to `node` from inside it.
    const input = {
      type: 'object',
      properties: { node: { ...node, properties: { probe: self } } },
    };
    const output = rewriteCyclicInputSchema(input) as {
      properties: { node: { properties: { probe: unknown } } };
    };
    const description = 'Nested value with the same structure as "node".';
    assert.deepEqual(
      output.properties.node.properties.probe,
      expected ? { type: 'object', description } : { description },
      JSON.stringify(node),
    );
  }
});
