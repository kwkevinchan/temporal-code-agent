#!/usr/bin/env node
/**
 * Repository boundary and hygiene checker:
 * 1. Package boundaries & license:
 *    - @temporal-code-agent/core must never import or depend on sandbox-sts, grant-backstage,
 *      or @kwkevinchan/backstage-plugin-ai-chat-common.
 *    - @temporal-code-agent/sandbox-sts must not import or depend on grant-backstage or ai-chat-common.
 *    - @temporal-code-agent/grant-backstage must not import or depend on sandbox-sts.
 *    - All workspace packages must be private, Apache-2.0, and have no publishConfig.
 *    - Root LICENSE must match the verbatim Apache-2.0 official text (SHA-256).
 * 2. Layers inside packages/core/src: see layer-rules.mjs.
 * 3. Public-repo hygiene:
 *    - No vendor-specific LLM defaults (OpenRouter, haiku).
 *    - No internal prototype terminology, image tags, or workflow prefixes.
 *    - No local filesystem paths, secrets, private keys, or non-RFC1918 /32 IP allowlists.
 *    - No tracked .env files.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { layerViolations } from './layer-rules.mjs';

const ROOT = process.cwd();
const APACHE_2_0_SHA256 = 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30';
const violations = [];

function fail(message) {
  violations.push(message);
}

function readJson(relPath) {
  return JSON.parse(readFileSync(join(ROOT, relPath), 'utf8'));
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

// --- 0. Official Apache-2.0 LICENSE integrity ---
try {
  const licenseBytes = readFileSync(join(ROOT, 'LICENSE'));
  const actualHash = createHash('sha256').update(licenseBytes).digest('hex');
  if (actualHash !== APACHE_2_0_SHA256) {
    fail(`LICENSE: SHA-256 mismatch (expected ${APACHE_2_0_SHA256}, got ${actualHash})`);
  }
} catch (error) {
  fail(`LICENSE: unable to read (${error.message})`);
}

// --- 1. Package metadata & dependency boundaries ---
const pkgPaths = [
  'packages/core/package.json',
  'packages/sandbox-sts/package.json',
  'packages/grant-backstage/package.json',
];

for (const rel of pkgPaths) {
  const pkg = readJson(rel);
  if (pkg.private !== true) fail(`${rel}: must set "private": true`);
  if (pkg.license !== 'Apache-2.0') fail(`${rel}: must set "license": "Apache-2.0"`);
  if ('publishConfig' in pkg) fail(`${rel}: must not set "publishConfig"`);
}

const corePkg = readJson('packages/core/package.json');
const coreDeps = {
  ...corePkg.dependencies,
  ...corePkg.devDependencies,
  ...corePkg.optionalDependencies,
  ...corePkg.peerDependencies,
};
for (const forbidden of [
  '@temporal-code-agent/sandbox-sts',
  '@temporal-code-agent/grant-backstage',
  '@kwkevinchan/backstage-plugin-ai-chat-common',
]) {
  if (forbidden in coreDeps) {
    fail(`packages/core/package.json: forbidden dependency "${forbidden}"`);
  }
}

const sandboxPkg = readJson('packages/sandbox-sts/package.json');
const sandboxDeps = {
  ...sandboxPkg.dependencies,
  ...sandboxPkg.devDependencies,
  ...sandboxPkg.optionalDependencies,
  ...sandboxPkg.peerDependencies,
};
for (const forbidden of [
  '@temporal-code-agent/grant-backstage',
  '@kwkevinchan/backstage-plugin-ai-chat-common',
]) {
  if (forbidden in sandboxDeps) {
    fail(`packages/sandbox-sts/package.json: forbidden dependency "${forbidden}"`);
  }
}

const grantPkg = readJson('packages/grant-backstage/package.json');
const grantDeps = {
  ...grantPkg.dependencies,
  ...grantPkg.devDependencies,
  ...grantPkg.optionalDependencies,
  ...grantPkg.peerDependencies,
};
for (const forbidden of [
  '@temporal-code-agent/sandbox-sts',
  '@kwkevinchan/backstage-plugin-ai-chat-common',
]) {
  if (forbidden in grantDeps) {
    fail(`packages/grant-backstage/package.json: forbidden dependency "${forbidden}"`);
  }
}

const lockfile = readFileSync(join(ROOT, 'package-lock.json'), 'utf8');
if (lockfile.includes('backstage-plugin-ai-chat-common')) {
  fail('package-lock.json: forbidden dependency "backstage-plugin-ai-chat-common"');
}

const coreTsconfig = readJson('packages/core/tsconfig.json');
if (Array.isArray(coreTsconfig.references) && coreTsconfig.references.length > 0) {
  fail('packages/core/tsconfig.json: references must be empty');
}

// Scan source imports for package boundary violations
function scanImports(dirRel, forbiddenPatterns) {
  const files = walkFiles(join(ROOT, dirRel)).filter(f => f.endsWith('.ts') || f.endsWith('.js') || f.endsWith('.mjs'));
  for (const file of files) {
    const rel = relative(ROOT, file);
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      for (const { label, re } of forbiddenPatterns) {
        if (re.test(line)) {
          fail(`${rel}:${idx + 1}: forbidden import/reference (${label})`);
        }
      }
    });
  }
}

scanImports('packages/core/src', [
  { label: 'sandbox-sts', re: /@temporal-code-agent\/sandbox-sts|\bsandbox-sts\b|statefulSetProvider/ },
  { label: 'grant-backstage', re: /@temporal-code-agent\/grant-backstage|\bgrant-backstage\b|backstage-plugin-ai-chat-common/ },
]);

scanImports('packages/sandbox-sts/src', [
  { label: 'grant-backstage', re: /@temporal-code-agent\/grant-backstage|\bgrant-backstage\b|backstage-plugin-ai-chat-common/ },
]);

scanImports('packages/grant-backstage/src', [
  { label: 'sandbox-sts', re: /@temporal-code-agent\/sandbox-sts|\bsandbox-sts\b|statefulSetProvider/ },
  { label: 'ai-chat-common', re: /backstage-plugin-ai-chat-common/ },
]);

// --- 2. Layers inside packages/core/src ---
const CORE_SRC = join(ROOT, 'packages/core/src');
for (const file of walkFiles(CORE_SRC)) {
  if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
  const path = relative(CORE_SRC, file).split(sep).join('/');
  for (const { line, message } of layerViolations(path, readFileSync(file, 'utf8'))) {
    fail(`packages/core/src/${path}:${line}: ${message}`);
  }
}

// --- 3. Public-repo hygiene checks ---
const hygieneRules = [
  { label: 'OpenRouter reference', re: /openrouter/i },
  { label: 'vendor default model (haiku)', re: /claude-haiku/i },
  { label: 'prototype/spike terminology', re: /\bpoc\b|（POC）|\(POC\)|\bphase\s+\d+\b|\bspike\b/i },
  { label: 'local home path', re: /\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|C:\\Users\\[A-Za-z0-9._-]+/ },
  { label: 'hardcoded secret token', re: /\b(ghp_[A-Za-z0-9]{20,}|sk-or-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{20,})\b/ },
  { label: 'GCP project id placeholder leak', re: /\bgcp-project\b|projects\/[a-z0-9-]+\/locations\//i },
];

// Detect public IPv4 /32 CIDR allowlists (RFC1918 10.x, 172.16-31.x, 192.168.x and 127.0.0.1 are allowed)
const cidr32Re = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/32\b/g;
function isPrivateOrLoopback(a, b) {
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

const allFiles = walkFiles(ROOT);
for (const file of allFiles) {
  const rel = relative(ROOT, file);
  if (
    rel === 'package-lock.json' ||
    rel === 'scripts/check-boundaries.mjs' ||
    rel.endsWith('.tsbuildinfo')
  ) {
    continue;
  }
  if (/(^|\/)\.env(\.|$)/.test(rel) && !rel.endsWith('.env.example')) {
    fail(`${rel}: .env file must not exist in repository`);
    continue;
  }
  const content = readFileSync(file, 'utf8');
  const lines = content.split('\n');
  lines.forEach((line, idx) => {
    for (const rule of hygieneRules) {
      if (rule.re.test(line)) {
        fail(`${rel}:${idx + 1}: matched ${rule.label}`);
      }
    }
    cidr32Re.lastIndex = 0;
    let match;
    while ((match = cidr32Re.exec(line)) !== null) {
      const a = Number(match[1]);
      const b = Number(match[2]);
      if (!isPrivateOrLoopback(a, b)) {
        fail(`${rel}:${idx + 1}: public /32 IP allowlist (${match[0]})`);
      }
    }
  });
}

// Check git tracked .env files if inside a git repo
try {
  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  for (const rel of tracked) {
    if (/(^|\/)\.env(\.|$)/.test(rel) && !rel.endsWith('.env.example')) {
      fail(`${rel}: tracked .env file`);
    }
  }
} catch {
  // Ignore when git metadata is unavailable
}

if (violations.length > 0) {
  console.error('Boundary check failed:');
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log('Boundary check passed: LICENSE SHA-256, package boundaries, and public-repo hygiene verified.');
