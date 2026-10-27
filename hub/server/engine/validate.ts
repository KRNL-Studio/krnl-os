// Checks a value against a Convex validator's JSON (schema documents, function
// arguments and return values), the way the Convex backend does.
import { convexToJson } from 'convex/values';
import { tableNumberOf } from './ids';
import { tableByNumber } from './registry';

/** What a value is, without what it holds: "a string", "an object". */
function kindOf(value: unknown) {
  if (value === null) return 'null';
  if (value === undefined) return 'nothing';
  if (Array.isArray(value)) return 'an array';
  if (value instanceof ArrayBuffer) return 'bytes';
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' &&
  v !== null &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

/**
 * `quote` puts the value in the error. Only arguments are quoted, since their caller sent them: a stored document or a
 * return value may hold a sealed credential or a token hash, and the error goes to logs and to the caller (KOB-122).
 */
export function validate(validator: any, value: unknown, path = '', quote = false): void {
  const fail = (what: string): never => {
    let shown: string;
    if (!quote) shown = kindOf(value);
    else
      try {
        shown = JSON.stringify(convexToJson(value as never))?.slice(0, 200);
      } catch {
        shown = String(value).slice(0, 200);
      }
    throw new Error(`Validator error${path ? ` at ${path}` : ''}: expected ${what}, got ${shown}`);
  };
  switch (validator.type) {
    case 'null':
      if (value !== null) fail('null');
      return;
    case 'number':
      if (typeof value !== 'number') fail('number');
      return;
    case 'bigint':
      if (typeof value !== 'bigint') fail('bigint');
      return;
    case 'commitTs':
      return;
    case 'boolean':
      if (typeof value !== 'boolean') fail('boolean');
      return;
    case 'string':
      if (typeof value !== 'string') fail('string');
      return;
    case 'bytes':
      if (!(value instanceof ArrayBuffer)) fail('bytes');
      return;
    case 'any':
      return;
    case 'literal':
      if (value !== validator.value) fail(JSON.stringify(validator.value));
      return;
    case 'id': {
      if (typeof value !== 'string') fail(`an ID for ${validator.tableName}`);
      const t = tableByNumber(tableNumberOf(value as string));
      // A component's ID validators name its own tables, so compare the bare name.
      if (!t || t.name !== validator.tableName) fail(`an ID for ${validator.tableName}`);
      return;
    }
    case 'array':
      if (!Array.isArray(value)) fail('array');
      (value as unknown[]).forEach((v, i) => validate(validator.value, v, `${path}[${i}]`, quote));
      return;
    case 'record':
      if (!isPlainObject(value)) fail('object');
      for (const [k, v] of Object.entries(value as object)) {
        validate(validator.keys, k, `${path}.${k}`, quote);
        validate(validator.values.fieldType, v, `${path}.${k}`, quote);
      }
      return;
    case 'union': {
      for (const v of validator.value) {
        try {
          validate(v, value, path, quote);
          return;
        } catch {
          // try the next member
        }
      }
      fail(
        `one of ${validator.value.map((v: any) => (v.type === 'literal' ? JSON.stringify(v.value) : v.type)).join(', ')}`,
      );
      return;
    }
    case 'object': {
      if (!isPlainObject(value)) fail('object');
      const obj = value as Record<string, unknown>;
      for (const [k, { fieldType, optional }] of Object.entries<any>(validator.value)) {
        if (obj[k] === undefined) {
          if (!optional) fail(`a value for required field "${k}"`);
        } else validate(fieldType, obj[k], `${path}.${k}`, quote);
      }
      for (const k of Object.keys(obj)) {
        if (obj[k] !== undefined && validator.value[k] === undefined) fail(`no field "${k}"`);
      }
      return;
    }
    default:
      throw new Error(`Unknown validator type ${validator.type}`);
  }
}
