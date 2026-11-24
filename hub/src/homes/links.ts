/* File links in a remote home's answers. A hosted core with no public origin names its files with relative
   links (`/api/storage/...`, krnl-api files_access.rs), which the page would read against its own origin:
   the local core. So the backend client makes them absolute on the way in, and relative again on the way
   out, so what is written back (a document's image, an attachment) is what the core gave. Only whole string
   values are changed, inside plain objects and arrays; nothing else is copied. */

const STORAGE = '/api/storage/';

function map(value: unknown, change: (s: string) => string | null): unknown {
  if (typeof value === 'string') return change(value) ?? value;
  if (Array.isArray(value)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const next = map(value[i], change);
      if (next !== value[i]) (out ??= value.slice())[i] = next;
    }
    return out ?? value;
  }
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    let out: Record<string, unknown> | null = null;
    for (const [k, v] of Object.entries(value)) {
      const next = map(v, change);
      if (next !== v) (out ??= { ...(value as Record<string, unknown>) })[k] = next;
    }
    return out ?? value;
  }
  return value;
}

export function absoluteLinks<T>(value: T, origin: string): T {
  if (!origin) return value;
  return map(value, (s) => (s.startsWith(STORAGE) ? `${origin}${s}` : null)) as T;
}

export function relativeLinks<T>(value: T, origin: string): T {
  if (!origin) return value;
  const prefix = `${origin}${STORAGE}`;
  return map(value, (s) => (s.startsWith(prefix) ? s.slice(origin.length) : null)) as T;
}

/** A link from the open home as something the page can load: relative links resolved against its origin. */
export function resolveHomeLink(link: string, origin: string): string {
  return origin && link.startsWith('/') && !link.startsWith('//') ? `${origin}${link}` : link;
}
