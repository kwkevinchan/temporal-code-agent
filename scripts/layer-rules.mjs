/**
 * Layer rules for packages/core/src, described in docs/architecture.md.
 *
 * This reads the source as text, so that the check runs without installed packages.
 */
import { isBuiltin } from 'node:module';
import { posix } from 'node:path';

/** From the inside to the outside. A layer imports only itself and the layers before it. */
const LAYERS = ['domain', 'usecases', 'adapters', 'infra'];
const WORKFLOW_ADAPTER = 'adapters/temporal-workflow';

const COMMENT_OR_STRING = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g;
/** `import … from`, `export … from`, `import '…'`, `import('…')` and `require('…')`. */
const IMPORT = /\b(?:from|import|require)\s*\(?\s*(['"])([^'"\n]+)\1/g;
const PROCESS_ENV = /\bprocess\s*(?:\?\.|\.)\s*env\b|\bprocess\s*\[\s*['"]env['"]\s*\]/g;

/**
 * Returns `{ line, message }` for each rule that a file breaks.
 * `path` is relative to packages/core/src and uses `/`.
 */
export function layerViolations(path, source) {
  const code = blankComments(source);
  const lineAt = index => code.slice(0, index).split('\n').length;
  const from = moduleOf(path);
  if (!LAYERS.includes(from.layer)) {
    return [{ line: 1, message: `file is outside the layers (${LAYERS.join(', ')})` }];
  }

  const found = [];
  for (const match of code.matchAll(IMPORT)) {
    const message = importProblem(path, from, match[2]);
    if (message) found.push({ line: lineAt(match.index), message });
  }
  if (isInner(from)) {
    for (const match of code.matchAll(PROCESS_ENV)) {
      found.push({ line: lineAt(match.index), message: `${from.layer} must not read process.env` });
    }
  }
  return found;
}

function importProblem(path, from, specifier) {
  if (specifier.startsWith('.')) {
    const to = moduleOf(posix.join(posix.dirname(path), specifier));
    if (LAYERS.indexOf(to.layer) > LAYERS.indexOf(from.layer)) {
      return `${from.layer} must not import ${to.layer} ("${specifier}")`;
    }
    if (from.name === 'domain/shared' && to.name !== from.name) {
      return `domain/shared must not import other domain modules ("${specifier}")`;
    }
    if (from.name === WORKFLOW_ADAPTER && to.layer === 'adapters' && to.name !== from.name) {
      return `${WORKFLOW_ADAPTER} must not import other adapters ("${specifier}")`;
    }
    return undefined;
  }
  if (isBuiltin(specifier) && (isInner(from) || from.name === WORKFLOW_ADAPTER)) {
    return `${isInner(from) ? from.layer : WORKFLOW_ADAPTER} must not import Node built-ins ("${specifier}")`;
  }
  if (specifier.startsWith('@temporalio/') && isInner(from)) {
    return `${from.layer} must not import the Temporal SDK ("${specifier}")`;
  }
  if (/^@temporalio\/workflow(?:\/|$)/.test(specifier) && from.name !== WORKFLOW_ADAPTER) {
    return `only ${WORKFLOW_ADAPTER} may import @temporalio/workflow`;
  }
  return undefined;
}

/** `domain` and `usecases` run inside the workflow sandbox, without Node.js or environment variables. */
function isInner({ layer }) {
  return layer === 'domain' || layer === 'usecases';
}

function moduleOf(path) {
  const [layer, folder] = path.split('/');
  return { layer, name: `${layer}/${folder}` };
}

/** Replaces comments with spaces, so that line numbers stay the same. */
function blankComments(source) {
  return source.replace(COMMENT_OR_STRING, text => (text.startsWith('/') ? text.replace(/[^\n]/g, ' ') : text));
}
