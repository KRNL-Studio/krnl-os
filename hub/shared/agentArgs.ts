export const INVALID_ARGUMENT_FIELD = 'Argument field names must use printable ASCII, contain at most 1,024 characters and never start with $.';

/** The field-name rules of convexToJson apply inside arrays and objects alike. */
export function validArgumentFields(args: unknown): boolean {
  const remaining = [args];
  while (remaining.length) {
    const value = remaining.pop();
    if (!value || typeof value !== 'object') continue;
    if (Array.isArray(value)) {
      for (const item of value) remaining.push(item);
      continue;
    }
    for (const [key, child] of Object.entries(value)) {
      if (key.length > 1024 || key.startsWith('$')) return false;
      for (let i = 0; i < key.length; i++) {
        const code = key.charCodeAt(i);
        if (code < 32 || code > 126) return false;
      }
      remaining.push(child);
    }
  }
  return true;
}
