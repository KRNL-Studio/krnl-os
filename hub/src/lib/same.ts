/**
 * Whether two things hold the same. A live change brings a whole answer again, so every row in it is a new object even
 * where nothing about it changed. `memo(Row, same)` then draws only the rows that say something new.
 *
 * It looks inside plain objects and lists alone. Anything else (a function, a Map, an element) is the same one or it is not.
 */
export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (!plain(a) || !plain(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => k in b && same(a[k], b[k]));
}

const plain = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && Object.getPrototypeOf(x) === Object.prototype && !('$$typeof' in x);
