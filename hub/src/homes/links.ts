/* File links in a remote home's answers. A hosted core with no public origin names its files with relative
   links (`/api/storage/...`, krnl-api files_access.rs), which the page would read against its own origin:
   the local core. So the backend client makes them absolute on the way in, and relative again on the way
   out, so what is written back (a document's image, an attachment) is what the core gave.

   Only file link fields are changed: a whole answer that is a link (an upload or media URL), or a string
   under a key that holds a link (`url`, `src`, `href`, `background`, `image` or any `...Url`). Text that
   happens to start with `/api/storage/` (a title, a message, a code block) is left as it is. Only plain
   objects and arrays are walked, and nothing else is copied. */

const STORAGE = '/api/storage/';
const LINK_KEYS = new Set(['url', 'src', 'href', 'background', 'image', 'link']);

/** Whether a value under `key` is a file link field. */
export function isLinkKey(key: string): boolean {
  return LINK_KEYS.has(key) || /^[a-z][A-Za-z0-9]*Url$/.test(key);
}

function map(value: unknown, change: (s: string) => string | null, linkField: boolean): unknown {
  if (typeof value === 'string') return linkField ? (change(value) ?? value) : value;
  if (Array.isArray(value)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < value.length; i++) {
      // The items of a list are what the list is: links in a list under a link key, or a list answered whole.
      const next = map(value[i], change, linkField);
      if (next !== value[i]) (out ??= value.slice())[i] = next;
    }
    return out ?? value;
  }
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    let out: Record<string, unknown> | null = null;
    for (const [k, v] of Object.entries(value)) {
      const next = map(v, change, isLinkKey(k));
      if (next !== v) (out ??= { ...(value as Record<string, unknown>) })[k] = next;
    }
    return out ?? value;
  }
  return value;
}

export function absoluteLinks<T>(value: T, origin: string): T {
  if (!origin) return value;
  return map(value, (s) => (s.startsWith(STORAGE) ? `${origin}${s}` : null), true) as T;
}

export function relativeLinks<T>(value: T, origin: string): T {
  if (!origin) return value;
  const prefix = `${origin}${STORAGE}`;
  return map(value, (s) => (s.startsWith(prefix) ? s.slice(origin.length) : null), true) as T;
}

/** A link from the open home as something the page can load: relative links resolved against its origin. */
export function resolveHomeLink(link: string, origin: string): string {
  return origin && link.startsWith('/') && !link.startsWith('//') ? `${origin}${link}` : link;
}

/** A board's pictures by file name (`boards.media`), as the canvas can load them: a hosted core's relative
 *  links resolved against its origin. The names are not link keys, so the answer's own rewriting leaves
 *  them alone. */
export function homeMediaLinks(media: Record<string, string>, origin: string): Record<string, string> {
  if (!origin) return media;
  let out: Record<string, string> | null = null;
  for (const [name, link] of Object.entries(media)) {
    if (!link.startsWith(STORAGE)) continue;
    (out ??= { ...media })[name] = `${origin}${link}`;
  }
  return out ?? media;
}
