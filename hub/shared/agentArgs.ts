export const INVALID_ARGUMENT_FIELD = 'Argument field names must use printable ASCII and contain at most 1,024 characters. They cannot start with $ or be __proto__.';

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
      if (key.length > 1024 || key.startsWith('$') || key === '__proto__') return false;
      for (let i = 0; i < key.length; i++) {
        const code = key.charCodeAt(i);
        if (code < 32 || code > 126) return false;
      }
      remaining.push(child);
    }
  }
  return true;
}

/** JSON.parse accepts lone UTF-16 surrogates, which the desktop JSON decoder refuses. */
export function wellFormedJsonStrings(body: unknown): boolean {
  const unpaired = /[\ud800-\udfff]/u;
  const remaining = [body];
  while (remaining.length) {
    const value = remaining.pop();
    if (typeof value === 'string' && unpaired.test(value)) return false;
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (unpaired.test(key)) return false;
        remaining.push(child);
      }
    }
  }
  return true;
}
