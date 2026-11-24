// Small helpers the built-in connectors share. Kept free of runtime imports: connectors only see the SDK.

/** Discards a response body without ever waiting on it for more than `ms`. */
export async function discardBody(res: Response, ms = 1000): Promise<void> {
  if (!res.body) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    res.body.cancel().catch(() => {}),
    new Promise<void>((r) => {
      timer = setTimeout(r, ms);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
}

export const round2 = (n: number): number => Math.round(n * 100) / 100;

/** A key segment: lower case, with anything but letters, digits, `.`, `_` and `-` made `-`. */
export const slug = (s: string): string =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'unknown';

export function obj(input: unknown, what: string): Record<string, unknown> {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error(`${what} must be an object`);
  return input as Record<string, unknown>;
}

export function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v.replace(/[,\s]/g, '')))) return Number(v.replace(/[,\s]/g, ''));
  if (v && typeof v === 'object' && !Array.isArray(v) && 'value' in v) return num((v as { value: unknown }).value);
  return null;
}

export function text(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(text).join(', ');
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return text(o.name ?? o.value ?? o.label ?? '');
  }
  return '';
}

/** Formats an amount with its currency, e.g. `₹1,234.50`. */
export function money(n: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency, maximumFractionDigits: 2 }).format(n);
  } catch {
    return `${round2(n)} ${currency}`;
  }
}

const UNSAFE = new Set(['__proto__', 'prototype', 'constructor']);

/** Reads `a.b.0.c` from parsed JSON, through own properties only. Unsafe or odd paths read nothing. */
export function dotPath(root: unknown, path: string): unknown {
  if (typeof path !== 'string' || path.length === 0 || path.length > 200) return undefined;
  let cur: unknown = root;
  for (const part of path.split('.')) {
    if (part === '' || UNSAFE.has(part)) return undefined;
    if (cur === null || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(part)) return undefined;
      cur = cur[Number(part)];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
  }
  return cur;
}
