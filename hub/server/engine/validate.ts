// Checks a value against a Convex validator's JSON (schema documents, function
// arguments and return values), the way the Convex backend does.
import { convexToJson } from 'convex/values';
import { tableNumberOf } from './ids';
import { tableByNumber } from './registry';

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

export function validate(validator: any, value: unknown, path = ''): void {
  const fail = (what: string): never => {
    let shown: string;
    try {
      shown = JSON.stringify(convexToJson(value as never));
    } catch {
      shown = String(value);
    }
    throw new Error(`Validator error${path ? ` at ${path}` : ''}: expected ${what}, got ${shown?.slice(0, 200)}`);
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
      (value as unknown[]).forEach((v, i) => validate(validator.value, v, `${path}[${i}]`));
      return;
    case 'record':
      if (!isPlainObject(value)) fail('object');
      for (const [k, v] of Object.entries(value as object)) {
        validate(validator.keys, k, `${path}.${k}`);
        validate(validator.values.fieldType, v, `${path}.${k}`);
      }
      return;
    case 'union': {
      for (const v of validator.value) {
        try {
          validate(v, value, path);
          return;
        } catch {
          // try the next member
        }
      }
      fail(`one of ${validator.value.map((v: any) => (v.type === 'literal' ? JSON.stringify(v.value) : v.type)).join(', ')}`);
      return;
    }
    case 'object': {
      if (!isPlainObject(value)) fail('object');
      const obj = value as Record<string, unknown>;
      for (const [k, { fieldType, optional }] of Object.entries<any>(validator.value)) {
        if (obj[k] === undefined) {
          if (!optional) fail(`a value for required field "${k}"`);
        } else validate(fieldType, obj[k], `${path}.${k}`);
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
