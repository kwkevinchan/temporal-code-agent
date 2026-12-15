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
 *    (6 non-empty columns, valid Helm chart column form, valid Since version).
 * 3. Verifies every relative Markdown link and #heading anchor across repository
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
  const startIdx = lines.findIndex(l => /^\| Variable \| Component \| Default \| Helm chart \| Description \| Since \|/.test(l.trim()));
  if (startIdx === -1) {
    fail('docs/configuration.md: missing Environment Variables table header');
  } else {
    const documentedVars = new Set();
    for (let i = startIdx + 2; i < lines.length; i++) {
      const raw = lines[i].trim();
      if (!raw.startsWith('|')) break;
      const cells = raw
        .slice(1, raw.endsWith('|') ? -1 : undefined)
        .split('|')
        .map(c => c.trim());
      if (cells.length !== 6) {
        fail(`docs/configuration.md:${i + 1}: expected 6 table columns, got ${cells.length}`);
        continue;
      }
      const [varCell, compCell, defCell, chartCell, descCell, sinceCell] = cells;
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
  `Documentation check passed: ${codeEnvVars.size} code env vars matched in docs/configuration.md, and ${mdFiles.length} Markdown files checked for relative links.`,
);
