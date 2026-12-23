#!/usr/bin/env node
/**
 * Documentation integrity checker:
 * 1. Verifies every non-passthrough environment variable read in entrypoint.mjs
 *    and packages/<pkg>/src (excluding *.test.ts) has a row in the Environment
 *    Variables table in docs/configuration.md, and vice versa.
 *    Note: the scanner matches property-access forms `env.X` and `process.env.X`
 *    (dynamic bracket lookups such as `env[tokenEnv]` are represented by
 *    PATTERN_ROWS `<MCP_STATIC_TOKEN_ENV>`).
 * 2. Validates every row of the Environment Variables table in docs/configuration.md
 *    (7 non-empty columns, valid Helm chart column form, valid Since version).
 *    The Feature page column is "—" or a relative Markdown link. The linked page
 *    must contain that variable name.
 * 3. Verifies every leaf value in charts/temporal-code-agent/values.yaml appears
 *    in the Helm Chart Values Mapping table by full dotted name and canonical
 *    default, both as backtick spans on the same row. Arrays and empty objects
 *    are leaves; nested maps are not.
 * 4. Verifies every relative Markdown link and #heading anchor across repository
 *    Markdown files resolves to an existing path and heading.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const ROOT = process.cwd();
const PASSTHROUGH_ENV = new Set([
  'PATH',
  'HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
]);
const PATTERN_ROWS = new Set(['<MCP_STATIC_TOKEN_ENV>']);
const violations = [];

function fail(message) {
  violations.push(message);
}

function checkFeaturePageCell(cell, varName, lineNo) {
  if (cell === '—') return;
  const match = /^\[[^\]]*\]\(([^)\s]+\.md)(?:#[^)\s]*)?\)$/.exec(cell);
  if (!match) {
    fail(
      `docs/configuration.md:${lineNo}: Feature page cell must be "—" or one relative .md link, got "${cell}"`,
    );
    return;
  }
  const target = resolve(dirname(join(ROOT, 'docs/configuration.md')), match[1]);
  if (!existsSync(target) || !statSync(target).isFile()) {
    fail(`docs/configuration.md:${lineNo}: Feature page "${match[1]}" for ${varName} does not exist`);
    return;
  }
  const text = readFileSync(target, 'utf8');
  if (!text.includes(varName)) {
    fail(
      `docs/configuration.md:${lineNo}: Feature page "${match[1]}" does not mention "${varName}"`,
    );
  }
}

/** Canonical default text for a values.yaml leaf. Empty string is `""`. */
function canonicalDefault(value) {
  if (typeof value === 'string') return value === '' ? '""' : value;
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return `[${value.map(canonicalDefault).join(', ')}]`;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 0) return '{}';
    return `{ ${keys.map(key => `${key}: ${canonicalDefault(value[key])}`).join(', ')} }`;
  }
  return '""';
}

function stripYamlComment(line) {
  let out = '';
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      out += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '#') break;
    out += ch;
  }
  return out.replace(/\s+$/, '');
}

function parseYamlScalar(raw) {
  const s = raw.trim();
  if (s === '' || s === '~' || s === 'null') return null;
  if (
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2) ||
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2)
  ) {
    const inner = s.slice(1, -1);
    return s.startsWith("'") ? inner.replace(/''/g, "'") : inner.replace(/\\"/g, '"');
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  return s;
}

function parseFlow(input) {
  const s = input.trim();
  let i = 0;
  function skip() {
    while (s[i] === ' ' || s[i] === '\t') i += 1;
  }
  function parseValue() {
    skip();
    if (s[i] === '[') return parseSeq();
    if (s[i] === '{') return parseMap();
    const start = i;
    let quote = '';
    while (i < s.length) {
      const ch = s[i];
      if (quote) {
        if (ch === quote) quote = '';
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === ',' || ch === ']' || ch === '}') break;
      i += 1;
    }
    return parseYamlScalar(s.slice(start, i));
  }
  function parseSeq() {
    i += 1;
    const arr = [];
    skip();
    if (s[i] === ']') {
      i += 1;
      return arr;
    }
    while (i < s.length) {
      arr.push(parseValue());
      skip();
      if (s[i] === ',') {
        i += 1;
        continue;
      }
      if (s[i] === ']') {
        i += 1;
        return arr;
      }
      throw new Error(`values.yaml: bad flow sequence near "${s.slice(i)}"`);
    }
    throw new Error('values.yaml: unterminated flow sequence');
  }
  function parseMap() {
    i += 1;
    const obj = {};
    skip();
    if (s[i] === '}') {
      i += 1;
      return obj;
    }
    while (i < s.length) {
      skip();
      let key = '';
      if (s[i] === "'" || s[i] === '"') {
        const q = s[i];
        i += 1;
        while (i < s.length && s[i] !== q) {
          key += s[i];
          i += 1;
        }
        i += 1;
      } else {
        while (i < s.length && s[i] !== ':' && s[i] !== '}') {
          key += s[i];
          i += 1;
        }
      }
      key = key.trim();
      skip();
      if (s[i] !== ':') throw new Error(`values.yaml: expected ':' after "${key}"`);
      i += 1;
      obj[key] = parseValue();
      skip();
      if (s[i] === ',') {
        i += 1;
        continue;
      }
      if (s[i] === '}') {
        i += 1;
        return obj;
      }
      throw new Error(`values.yaml: bad flow map near "${s.slice(i)}"`);
    }
    throw new Error('values.yaml: unterminated flow map');
  }
  const value = parseValue();
  skip();
  if (i !== s.length) throw new Error(`values.yaml: trailing flow text "${s.slice(i)}"`);
  return value;
}

function findTopColon(s) {
  let quote = '';
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ']' || ch === '}') {
      depth -= 1;
      continue;
    }
    if (ch === ':' && depth === 0) return i;
  }
  return -1;
}

function parseSeqItem(itemText) {
  const trimmed = itemText.trim();
  if (!trimmed) return { node: null, nested: null };
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    return { node: parseFlow(trimmed), nested: null };
  }
  const colon = findTopColon(trimmed);
  if (colon > 0) {
    const key = trimmed.slice(0, colon).trim();
    const rest = trimmed.slice(colon + 1).trim();
    const obj = {};
    if (!rest) {
      return { node: obj, nested: { type: 'pending', key, owner: obj } };
    }
    obj[key] = rest.startsWith('[') || rest.startsWith('{') ? parseFlow(rest) : parseYamlScalar(rest);
    return { node: obj, nested: { type: 'map', value: obj } };
  }
  return { node: parseYamlScalar(trimmed), nested: null };
}

function realizePending(frame, asType) {
  if (frame.type !== 'pending') return;
  const created = asType === 'seq' ? [] : {};
  frame.owner[frame.key] = created;
  frame.type = asType;
  frame.value = created;
}

/**
 * Parse the chart values file. Enough for this chart: nested maps, block
 * sequences, flow collections, quotes, and trailing comments. Arrays and
 * empty objects stay as leaves.
 */
function parseValuesYaml(text) {
  const root = {};
  const stack = [{ indent: -1, type: 'map', value: root }];
  function current() {
    return stack[stack.length - 1];
  }
  function parentAt(indent) {
    while (stack.length > 1 && current().indent >= indent) stack.pop();
    return current();
  }
  for (const rawLine of text.split('\n')) {
    const line = stripYamlComment(rawLine);
    if (!line.trim()) continue;
    const indent = line.match(/^ */)[0].length;
    const content = line.slice(indent);
    if (content.startsWith('- ')) {
      const parent = parentAt(indent);
      realizePending(parent, 'seq');
      if (parent.type !== 'seq') {
        throw new Error(`values.yaml: sequence item is not under a sequence ("${content}")`);
      }
      const item = parseSeqItem(content.slice(2));
      parent.value.push(item.node);
      if (item.nested) {
        stack.push({ indent, ...item.nested, value: item.nested.value ?? item.node });
      }
      continue;
    }
    const colon = findTopColon(content);
    if (colon < 1) throw new Error(`values.yaml: cannot parse "${content}"`);
    const key = content.slice(0, colon).trim();
    const rest = content.slice(colon + 1).trim();
    const parent = parentAt(indent);
    realizePending(parent, 'map');
    if (parent.type !== 'map') throw new Error(`values.yaml: key "${key}" is not under a map`);
    if (!rest) {
      stack.push({ indent, type: 'pending', key, owner: parent.value });
    } else if (rest.startsWith('[') || rest.startsWith('{')) {
      parent.value[key] = parseFlow(rest);
    } else {
      parent.value[key] = parseYamlScalar(rest);
    }
  }
  return root;
}

function collectLeaves(node, prefix, out) {
  if (node && typeof node === 'object' && !Array.isArray(node)) {
    const keys = Object.keys(node);
    if (keys.length === 0 && prefix) {
      out.push([prefix, node]);
      return;
    }
    for (const key of keys) {
      collectLeaves(node[key], prefix ? `${prefix}.${key}` : key, out);
    }
    return;
  }
  if (prefix) out.push([prefix, node]);
}

function checkHelmLeaves(configText) {
  const valuesPath = join(ROOT, 'charts/temporal-code-agent/values.yaml');
  if (!existsSync(valuesPath)) {
    fail('charts/temporal-code-agent/values.yaml: file does not exist');
    return;
  }
  let leaves;
  try {
    const root = parseValuesYaml(readFileSync(valuesPath, 'utf8'));
    leaves = [];
    collectLeaves(root, '', leaves);
  } catch (error) {
    fail(`charts/temporal-code-agent/values.yaml: ${error.message}`);
    return;
  }
  const lines = configText.split('\n');
  const header = lines.findIndex(l => /^\| Chart value \| Default \| Effect \/ environment variable \|/.test(l.trim()));
  if (header === -1) {
    fail('docs/configuration.md: missing Helm Chart Values Mapping table header');
    return;
  }
  const rows = [];
  for (let i = header + 2; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw.startsWith('|')) break;
    const spans = [...raw.matchAll(/`([^`]*)`/g)].map(m => m[1]);
    rows.push(spans);
  }
  for (const [name, value] of leaves) {
    const expected = canonicalDefault(value);
    const found = rows.some(spans => spans.includes(name) && spans.includes(expected));
    if (!found) {
      fail(
        `docs/configuration.md: Helm chart value "${name}" default \`${expected}\` is missing from the Helm Chart Values Mapping table (full name and default must be backtick spans on the same row)`,
      );
    }
  }
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.git') continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkFiles(full, out);
    } else if (st.isFile()) {
      out.push(full);
    }
  }
  return out;
}

// --- 1. Collect environment variables read in production code ---
const codeFiles = [
  join(ROOT, 'entrypoint.mjs'),
  ...walkFiles(join(ROOT, 'packages')).filter(
    f =>
      /packages\/[^/]+\/src\//.test(relative(ROOT, f).replace(/\\/g, '/')) &&
      (f.endsWith('.ts') || f.endsWith('.js') || f.endsWith('.mjs')) &&
      !f.endsWith('.test.ts'),
  ),
];

const codeEnvVars = new Map(); // varName -> first location
const envAccessRe = /\b(?:process\.)?env\.([A-Z][A-Z0-9_]*)\b/g;

for (const file of codeFiles) {
  const rel = relative(ROOT, file);
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
    envAccessRe.lastIndex = 0;
    let m;
    while ((m = envAccessRe.exec(line)) !== null) {
      const name = m[1];
      if (PASSTHROUGH_ENV.has(name)) continue;
      if (!codeEnvVars.has(name)) {
        codeEnvVars.set(name, `${rel}:${idx + 1}`);
      }
    }
  });
}

// --- 2. Parse docs/configuration.md Environment Variables table ---
const configDocPath = join(ROOT, 'docs/configuration.md');
if (!existsSync(configDocPath)) {
  fail('docs/configuration.md: file does not exist');
} else {
  const lines = readFileSync(configDocPath, 'utf8').split('\n');
  const header7 = /^\| Variable \| Component \| Default \| Helm chart \| Description \| Since \| Feature page \|/;
  const header6 = /^\| Variable \| Component \| Default \| Helm chart \| Description \| Since \|/;
  const startIdx = lines.findIndex(l => header7.test(l.trim()));
  if (startIdx === -1) {
    if (lines.some(l => header6.test(l.trim()))) {
      fail('docs/configuration.md: Environment Variables table is missing the Feature page column');
    } else {
      fail('docs/configuration.md: missing Environment Variables table header');
    }
  } else {
    const documentedVars = new Set();
    for (let i = startIdx + 2; i < lines.length; i++) {
      const raw = lines[i].trim();
      if (!raw.startsWith('|')) break;
      const cells = raw
        .slice(1, raw.endsWith('|') ? -1 : undefined)
        .split('|')
        .map(c => c.trim());
      if (cells.length !== 7) {
        fail(`docs/configuration.md:${i + 1}: expected 7 table columns, got ${cells.length}`);
        continue;
      }
      const [varCell, compCell, defCell, chartCell, descCell, sinceCell, featureCell] = cells;
      for (const [colIdx, cell] of cells.entries()) {
        if (!cell) {
          fail(`docs/configuration.md:${i + 1}: column ${colIdx + 1} is empty`);
        }
      }
      const varMatch = /^`([A-Z][A-Z0-9_]*|<MCP_STATIC_TOKEN_ENV>)`$/.exec(varCell);
      if (!varMatch) {
        fail(`docs/configuration.md:${i + 1}: invalid Variable cell "${varCell}"`);
        continue;
      }
      const varName = varMatch[1];
      if (documentedVars.has(varName)) {
        fail(`docs/configuration.md:${i + 1}: duplicate Variable row "${varName}"`);
      }
      documentedVars.add(varName);

      if (!/^`(orchestrator|sandbox)`(?:,\s*`(orchestrator|sandbox)`)?$/.test(compCell)) {
        fail(`docs/configuration.md:${i + 1}: invalid Component cell "${compCell}"`);
      }
      const validChart =
        chartCell === 'Set by chart (do not override)' ||
        chartCell === 'Not set by chart' ||
        /^`[a-zA-Z0-9_.<>]+`(?:,\s*`[a-zA-Z0-9_.<>]+`)*$/.test(chartCell);
      if (!validChart) {
        fail(
          `docs/configuration.md:${i + 1}: Helm chart cell "${chartCell}" must be value path(s), "Set by chart (do not override)", or "Not set by chart"`,
        );
      }
      if (!/^`v\d+\.\d+\.\d+`$/.test(sinceCell)) {
        fail(`docs/configuration.md:${i + 1}: invalid Since cell "${sinceCell}"`);
      }
      checkFeaturePageCell(featureCell, varName, i + 1);
      void defCell;
      void descCell;
    }

    for (const [name, loc] of codeEnvVars.entries()) {
      if (!documentedVars.has(name)) {
        fail(`Environment variable "${name}" (read at ${loc}) is missing from docs/configuration.md`);
      }
    }
    for (const name of documentedVars) {
      if (PATTERN_ROWS.has(name)) continue;
      if (!codeEnvVars.has(name)) {
        fail(`docs/configuration.md lists "${name}", which is not read anywhere in production code`);
      }
    }
  }
  checkHelmLeaves(lines.join('\n'));
}

// --- 3. Verify relative Markdown links and heading anchors ---
function githubSlug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

const slugCache = new Map();
function headingsFor(mdPath) {
  if (slugCache.has(mdPath)) return slugCache.get(mdPath);
  const slugs = new Set();
  const counts = new Map();
  const lines = readFileSync(mdPath, 'utf8').split('\n');
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const base = githubSlug(m[1]);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }
  slugCache.set(mdPath, slugs);
  return slugs;
}

const mdFiles = walkFiles(ROOT).filter(f => f.endsWith('.md'));
const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;

for (const mdFile of mdFiles) {
  const rel = relative(ROOT, mdFile);
  const lines = readFileSync(mdFile, 'utf8').split('\n');
  let inFence = false;
  lines.forEach((line, idx) => {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    const stripped = line.replace(/`[^`]*`/g, '');
    linkRe.lastIndex = 0;
    let m;
    while ((m = linkRe.exec(stripped)) !== null) {
      const rawTarget = m[1].trim().split(/\s+/)[0];
      if (
        !rawTarget ||
        rawTarget.startsWith('http://') ||
        rawTarget.startsWith('https://') ||
        rawTarget.startsWith('mailto:')
      ) {
        continue;
      }
      const [pathPart, hashPart] = rawTarget.split('#');
      const targetPath = pathPart ? resolve(dirname(mdFile), pathPart) : mdFile;
      if (!existsSync(targetPath)) {
        fail(`${rel}:${idx + 1}: broken relative link "${rawTarget}"`);
        continue;
      }
      if (hashPart !== undefined && hashPart.length > 0 && targetPath.endsWith('.md') && statSync(targetPath).isFile()) {
        const slugs = headingsFor(targetPath);
        if (!slugs.has(hashPart.toLowerCase())) {
          fail(`${rel}:${idx + 1}: broken heading anchor "#${hashPart}" in "${rawTarget}"`);
        }
      }
    }
  });
}

if (violations.length > 0) {
  console.error('Documentation check failed:');
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(
  `Documentation check passed: ${codeEnvVars.size} code env vars matched in docs/configuration.md, Helm chart leaves matched the values mapping, and ${mdFiles.length} Markdown files checked for relative links.`,
);
