// TODO(refactor): migrate in subsequent layer commit
import type { JsonObject, WorkflowContract, WorkflowContractOperation } from '../../delegationTypes';

export type SchemaValidationResult =
  | { valid: true }
  | { valid: false; errors: string[] };

/**
 * Lightweight, workflow-sandbox-safe JSON Schema (draft-07 subset) validator
 * used at runtime to validate child workflow inputs and outputs against
 * versioned contracts embedded in `TemporalWorkflow` entities.
 */
export function validateJsonSchema(schema: JsonObject, value: unknown, path = '$'): SchemaValidationResult {
  const errors: string[] = [];
  checkNode(schema, value, path, errors);
  return errors.length === 0 ? { valid: true } : { valid: false, errors };
}

export function resolveContractOperation(
  contract: WorkflowContract,
  operationName?: string,
): WorkflowContractOperation {
  if (!Array.isArray(contract.operations) || contract.operations.length === 0) {
    throw new Error(`workflow contract ${contract.version} has no operations`);
  }
  if (operationName) {
    const found = contract.operations.find(op => op.name === operationName);
    if (!found) {
      throw new Error(`operation "${operationName}" not found in workflow contract ${contract.version}`);
    }
    return found;
  }
  return contract.operations.find(op => op.name === 'execute') ?? contract.operations[0];
}

function checkNode(schema: JsonObject, value: unknown, path: string, errors: string[]): void {
  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some(candidate => deepEqual(candidate, value));
    if (!matched) {
      errors.push(`${path}: value must be one of ${JSON.stringify(schema.enum)}`);
      return;
    }
  }

  if (schema.const !== undefined && !deepEqual(schema.const, value)) {
    errors.push(`${path}: value must equal ${JSON.stringify(schema.const)}`);
    return;
  }

  const expectedType = schema.type;
  if (typeof expectedType === 'string' || Array.isArray(expectedType)) {
    const types = Array.isArray(expectedType) ? expectedType : [expectedType];
    if (!types.some(t => typeof t === 'string' && matchesType(t, value))) {
      errors.push(`${path}: expected type ${types.join(' | ')}`);
      return;
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: length must be >= ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: length must be <= ${schema.maxLength}`);
    }
    if (typeof schema.pattern === 'string') {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) {
        errors.push(`${path}: must match pattern ${schema.pattern}`);
      }
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: must be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: must be <= ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      errors.push(`${path}: must be > ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      errors.push(`${path}: must be < ${schema.exclusiveMaximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path}: must have at least ${schema.minItems} item(s)`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path}: must have at most ${schema.maxItems} item(s)`);
    }
    if (isPlainObject(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        checkNode(schema.items, value[i], `${path}[${i}]`, errors);
      }
    }
  }

  if (isPlainObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (typeof req === 'string' && !(req in value)) {
          errors.push(`${path}.${req}: is required`);
        }
      }
    }
    const properties = isPlainObject(schema.properties) ? (schema.properties as Record<string, unknown>) : undefined;
    for (const [key, propVal] of Object.entries(value)) {
      if (properties && key in properties) {
        const propSchema = properties[key];
        if (isPlainObject(propSchema)) {
          checkNode(propSchema, propVal, `${path}.${key}`, errors);
        }
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: additional property is not allowed`);
      } else if (isPlainObject(schema.additionalProperties)) {
        checkNode(schema.additionalProperties, propVal, `${path}.${key}`, errors);
      }
    }
  }
}

function matchesType(expected: string, value: unknown): boolean {
  switch (expected) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
    default:
      return false;
  }
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return keysA.length === keysB.length && keysA.every(k => k in b && deepEqual(a[k], b[k]));
  }
  return false;
}
