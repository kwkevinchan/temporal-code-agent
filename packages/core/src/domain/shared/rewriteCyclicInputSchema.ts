import { isRecord } from './record';

/**
 * Rewrites a tool input schema for publication.
 *
 * A schema with no reference cycle is returned as the same value. When a cycle
 * exists, recognized `$ref`s are inlined and a `$ref` back to a schema already
 * on the path becomes a short placeholder, so the published schema has no
 * `$ref` left. `$defs` and `definitions` are removed. The input is not mutated.
 * Anything unexpected yields `{ type: 'object' }`.
 *
 * Inlining stops after 2000 schema nodes and the schema is rebuilt without
 * inlining, so a shared chain of references cannot expand without bound.
 */

const MAX_SCHEMA_NODES = 2000;

const FIXED_DESCRIPTION = 'Nested value. The description of the tool shows its structure.';

const MAP_KEYWORDS = new Set(['properties', 'patternProperties', 'dependentSchemas']);
const ARRAY_KEYWORDS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);
const SINGLE_KEYWORDS = new Set([
  'additionalItems',
  'additionalProperties',
  'unevaluatedItems',
  'unevaluatedProperties',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
]);
const COMBINER_KEYWORDS = new Set(['anyOf', 'oneOf', 'allOf']);

type SchemaObject = Record<string, unknown>;

type Place =
  | { readonly kind: 'input' }
  | { readonly kind: 'field'; readonly name: string }
  | { readonly kind: 'inside'; readonly name: string };

class SchemaSizeLimit extends Error {
  constructor() {
    super('tool input schema exceeded the rewrite node limit');
    this.name = 'SchemaSizeLimit';
  }
}

/** Schema to publish for one upstream tool input schema. */
export function rewriteCyclicInputSchema(schema: unknown): unknown {
  try {
    if (!schemaHasCycle(schema)) return schema;
    try {
      return ensureRootObjectType(schema, rewriteSchema(schema, true));
    } catch (error) {
      if (!(error instanceof SchemaSizeLimit)) throw error;
    }
    return ensureRootObjectType(schema, rewriteSchema(schema, false));
  } catch {
    return { type: 'object' };
  }
}

function rewriteSchema(schema: unknown, expanding: boolean): unknown {
  if (!isRecord(schema)) return schema;
  return new SchemaRewriter(schema, expanding).rewrite(schema, { kind: 'input' });
}

function ensureRootObjectType(original: unknown, output: unknown): unknown {
  if (!isRecord(original) || original.type !== 'object') return output;
  if (!isRecord(output)) return { type: 'object' };
  if (output.type === 'object') return output;
  const rest: SchemaObject = {};
  for (const key of Object.keys(output)) {
    if (key !== 'type') rest[key] = output[key];
  }
  return { type: 'object', ...rest };
}

function schemaHasCycle(root: unknown): boolean {
  if (!isRecord(root)) return false;
  const stack = new Set<SchemaObject>();
  const done = new Set<SchemaObject>();
  const walk = (node: SchemaObject): boolean => {
    if (done.has(node)) return false;
    if (stack.has(node)) return true;
    stack.add(node);
    let cyclic = false;
    if (Object.hasOwn(node, '$ref')) {
      const target = resolveRef(root, node.$ref);
      if (target && walk(target)) cyclic = true;
    }
    if (!cyclic && forEachSchemaChild(node, walk)) cyclic = true;
    stack.delete(node);
    if (!cyclic) done.add(node);
    return cyclic;
  };
  return walk(root);
}

/** Returns true when `visit` asks to stop. `$defs` and `definitions` are not schema positions. */
function forEachSchemaChild(node: SchemaObject, visit: (child: SchemaObject) => boolean): boolean {
  for (const key of Object.keys(node)) {
    if (key === '$defs' || key === 'definitions') continue;
    const value = node[key];
    if (MAP_KEYWORDS.has(key)) {
      if (!isRecord(value)) continue;
      for (const child of Object.values(value)) {
        if (isRecord(child) && visit(child)) return true;
      }
      continue;
    }
    if (key === 'items' && Array.isArray(value)) {
      for (const child of value) {
        if (isRecord(child) && visit(child)) return true;
      }
      continue;
    }
    if (ARRAY_KEYWORDS.has(key) && Array.isArray(value)) {
      for (const child of value) {
        if (isRecord(child) && visit(child)) return true;
      }
      continue;
    }
    if ((SINGLE_KEYWORDS.has(key) || key === 'items') && isRecord(value) && visit(value)) return true;
  }
  return false;
}

/**
 * `#` and `#/` JSON Pointers into `root`. Percent-decode each token, then
 * decode `~1` to `/` and `~0` to `~`. Anything else is unrecognized.
 */
function resolveRef(root: unknown, ref: unknown): SchemaObject | undefined {
  if (ref === '#') return isRecord(root) ? root : undefined;
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined;
  let current: unknown = root;
  for (const raw of ref.slice(2).split('/')) {
    const token = decodePointerToken(raw);
    if (token === undefined) return undefined;
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(token)) return undefined;
      const index = Number(token);
      if (index >= current.length) return undefined;
      current = current[index];
      continue;
    }
    if (!isRecord(current) || !Object.hasOwn(current, token)) return undefined;
    current = current[token];
  }
  return isRecord(current) ? current : undefined;
}

function decodePointerToken(raw: string): string | undefined {
  try {
    return decodeJsonPointer(decodeURIComponent(raw));
  } catch {
    return undefined;
  }
}

/** JSON Pointer unescape. `~1` is replaced before `~0`. */
function decodeJsonPointer(value: string): string {
  return value.replaceAll('~1', '/').replaceAll('~0', '~');
}

function childPlace(place: Place, keyword: string): Place {
  if (COMBINER_KEYWORDS.has(keyword)) return place;
  if (place.kind === 'field') return { kind: 'inside', name: place.name };
  return place;
}

function nestedDescription(place: Place): string {
  if (place.kind === 'field') return `Nested value with the same structure as "${place.name}".`;
  if (place.kind === 'inside') return `Nested value with the same structure as a value inside "${place.name}".`;
  return 'Nested value with the same structure as the input.';
}

function withSiblingDescription(text: string, sibling: string | undefined): string {
  return sibling === undefined ? text : `${sibling} ${text}`;
}

function typeIsOnlyObject(value: unknown): boolean {
  if (value === 'object') return true;
  return Array.isArray(value) && value.length > 0 && value.every(item => item === 'object');
}

/** A schema whose verdict depends on another one. `open` is set for a branch of `allOf`. */
interface Dependent {
  readonly schema: SchemaObject;
  /** Branches of the same `allOf` that can still turn out to accept only objects. */
  readonly open?: { count: number };
}

/**
 * The schemas under `root` that accept nothing but objects.
 *
 * All verdicts are worked out together, and each link between two schemas is
 * followed at most once per step, so the time grows with the size of the schema
 * and not with the number of paths through nested `anyOf`, `oneOf` and `allOf`.
 *
 * 1. Find the schemas that can accept another type, and pass that on to the
 *    schemas that depend on them.
 * 2. Of the others, keep those that lead to a schema that is an object for
 *    certain. A loop that leads nowhere else says nothing about the type.
 */
function objectOnlySchemas(root: SchemaObject): Set<SchemaObject> {
  const dependents = new Map<SchemaObject, Dependent[]>();
  const otherType = new Set<SchemaObject>();
  const objectOnly = new Set<SchemaObject>();
  const certain: SchemaObject[] = [];

  const depend = (target: SchemaObject, dependent: Dependent) => {
    const known = dependents.get(target);
    if (known) known.push(dependent);
    else dependents.set(target, [dependent]);
  };

  for (const schema of reachableSchemas(root)) {
    if (Object.hasOwn(schema, 'type')) {
      if (typeIsOnlyObject(schema.type)) certain.push(schema);
      else otherType.add(schema);
      continue;
    }
    let constrained = false;
    for (const keyword of COMBINER_KEYWORDS) {
      const branches = schema[keyword];
      if (!Array.isArray(branches)) continue;
      constrained = true;
      const schemas = branches.filter(isRecord);
      if (keyword === 'allOf') {
        // One branch that accepts only objects is enough.
        const open = { count: schemas.length };
        if (open.count === 0) otherType.add(schema);
        for (const branch of schemas) depend(branch, { schema, open });
        continue;
      }
      if (schemas.length < branches.length) otherType.add(schema);
      if (branches.length === 0) certain.push(schema);
      for (const branch of schemas) depend(branch, { schema });
    }
    if (Object.hasOwn(schema, '$ref')) {
      constrained = true;
      const target = resolveRef(root, schema.$ref);
      if (target) depend(target, { schema });
      else otherType.add(schema);
    }
    if (!constrained) otherType.add(schema);
  }

  // A set also visits the entries that are added while it is walked.
  for (const schema of otherType) {
    for (const dependent of dependents.get(schema) ?? []) {
      if (dependent.open && --dependent.open.count > 0) continue;
      otherType.add(dependent.schema);
    }
  }
  for (const schema of certain) {
    if (!otherType.has(schema)) objectOnly.add(schema);
  }
  for (const schema of objectOnly) {
    for (const dependent of dependents.get(schema) ?? []) {
      if (!otherType.has(dependent.schema)) objectOnly.add(dependent.schema);
    }
  }
  return objectOnly;
}

/** Every schema that schema positions and recognized `$ref`s lead to, `root` included. */
function reachableSchemas(root: SchemaObject): Set<SchemaObject> {
  const reached = new Set<SchemaObject>([root]);
  for (const schema of reached) {
    forEachSchemaChild(schema, child => {
      reached.add(child);
      return false;
    });
    const target = Object.hasOwn(schema, '$ref') ? resolveRef(root, schema.$ref) : undefined;
    if (target) reached.add(target);
  }
  return reached;
}

class SchemaRewriter {
  private readonly stack: SchemaObject[] = [];
  private readonly places: Place[] = [];
  private count = 0;
  private objectOnly?: ReadonlySet<SchemaObject>;

  constructor(
    private readonly root: SchemaObject,
    private readonly expanding: boolean,
  ) {}

  rewrite(node: unknown, place: Place): unknown {
    if (typeof node === 'boolean') return node;
    if (!isRecord(node)) return node;
    const seen = this.stack.indexOf(node);
    if (seen !== -1) return this.cyclePlaceholder(node, this.places[seen] ?? place, undefined);
    this.count += 1;
    if (this.expanding && this.count > MAX_SCHEMA_NODES) throw new SchemaSizeLimit();
    this.stack.push(node);
    this.places.push(place);
    try {
      if (Object.hasOwn(node, '$ref')) return this.expandRef(node, place);
      return this.copySchema(node, place);
    } finally {
      this.stack.pop();
      this.places.pop();
    }
  }

  private expandRef(node: SchemaObject, place: Place): unknown {
    const description = typeof node.description === 'string' ? node.description : undefined;
    const target = resolveRef(this.root, node.$ref);
    if (!target) return fixedPlaceholder(description);
    const index = this.stack.indexOf(target);
    if (index !== -1) return this.cyclePlaceholder(target, this.places[index] ?? place, description);
    // Non-expanding mode never follows a ref, so a wide shared chain stays linear.
    if (!this.expanding) return fixedPlaceholder(description);
    const inlined = this.rewrite(target, place);
    if (description === undefined) return inlined;
    return applyDescription(inlined, description);
  }

  private cyclePlaceholder(target: SchemaObject, place: Place, sibling: string | undefined): SchemaObject {
    const description = withSiblingDescription(nestedDescription(place), sibling);
    const placeholder: SchemaObject = {};
    this.objectOnly ??= objectOnlySchemas(this.root);
    if (this.objectOnly.has(target)) placeholder.type = 'object';
    placeholder.description = description;
    return placeholder;
  }

  private copySchema(node: SchemaObject, place: Place): SchemaObject {
    const out: SchemaObject = {};
    for (const key of Object.keys(node)) {
      if (key === '$defs' || key === 'definitions') continue;
      const value = node[key];
      if (MAP_KEYWORDS.has(key)) out[key] = this.copyMap(value);
      else if (key === 'items') out[key] = this.copyItems(value, place);
      else if (ARRAY_KEYWORDS.has(key)) out[key] = this.copyArray(value, place, key);
      else if (SINGLE_KEYWORDS.has(key)) out[key] = this.copySingle(value, childPlace(place, key));
      else out[key] = value;
    }
    return out;
  }

  private copyMap(value: unknown): unknown {
    if (!isRecord(value)) return value;
    const out: SchemaObject = {};
    for (const name of Object.keys(value)) {
      out[name] = this.copySingle(value[name], { kind: 'field', name });
    }
    return out;
  }

  private copyArray(value: unknown, place: Place, keyword: string): unknown {
    if (!Array.isArray(value)) return value;
    const next = childPlace(place, keyword);
    return value.map(item => this.copySingle(item, next));
  }

  private copyItems(value: unknown, place: Place): unknown {
    if (Array.isArray(value)) return this.copyArray(value, place, 'items');
    return this.copySingle(value, childPlace(place, 'items'));
  }

  private copySingle(value: unknown, place: Place): unknown {
    if (typeof value === 'boolean' || isRecord(value)) return this.rewrite(value, place);
    return value;
  }
}

function fixedPlaceholder(sibling: string | undefined): SchemaObject {
  return { description: withSiblingDescription(FIXED_DESCRIPTION, sibling) };
}

/** Sibling `description` on an inlined `$ref` replaces the target description. */
function applyDescription(value: unknown, description: string): unknown {
  if (!isRecord(value)) return { description };
  return { ...value, description };
}
