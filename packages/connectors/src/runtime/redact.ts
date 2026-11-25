// The scrubber every outward string passes through: log lines, error messages, stored errors,
// cursors and webhook payloads, and each request sent to krnl-serve. It knows every secret the vault
// holds and replaces each one — and the encodings it is likely to travel in — with a marker.
//
// Structured data is scrubbed field by field, before it is serialized (`scrubDeep`), so a number
// can never be mangled by a secret that happens to be numeric, and serialization cannot split a
// secret across escapes the scrubber does not know.
//
// Per secret, one pattern matches each character as itself, its JSON escape (`\"`, `\/`, `\uXXXX`
// in either case) or its percent-encoded UTF-8 bytes (`%2F` / `%2f`, `+` for a space), in any
// mixture; plus its base64 (standard and URL-safe, at each alignment inside a larger blob) and its
// hex in either case.

export const REDACTED = '[REDACTED]';
/** Shorter values are too likely to occur by chance to replace safely. */
const MIN_SECRET = 6;
const MAX_DEPTH = 32;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
/** A hex string matched in either case. */
const anyCase = (hex: string) => [...hex].map((c) => (/[a-f]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c)).join('');

const JSON_SHORT: Record<string, string> = { '"': '\\"', '\\': '\\\\', '/': '\\/', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t' };

function charPattern(ch: string): string {
  const alts = new Set<string>([escapeRe(ch)]);
  const short = JSON_SHORT[ch];
  if (short) alts.add(escapeRe(short));
  let units = '';
  for (let i = 0; i < ch.length; i++) units += '\\\\u' + anyCase(ch.charCodeAt(i).toString(16).padStart(4, '0'));
  alts.add(units);
  alts.add([...Buffer.from(ch, 'utf8')].map((b) => '%' + anyCase(b.toString(16).padStart(2, '0'))).join(''));
  if (ch === ' ') alts.add('\\+');
  return alts.size === 1 ? [...alts][0]! : `(?:${[...alts].join('|')})`;
}

/** The stretch of base64 that depends only on `secret` when it starts `offset` bytes into a blob. */
function base64Inner(secret: Buffer, offset: number, url: boolean): string | null {
  const enc = Buffer.concat([Buffer.alloc(offset), secret]).toString(url ? 'base64url' : 'base64');
  const start = Math.ceil((8 * offset) / 6);
  const end = Math.floor((8 * (offset + secret.length)) / 6);
  const inner = enc.slice(start, end);
  return inner.length >= 8 ? inner : null;
}

function patternFor(secret: string): RegExp {
  const bytes = Buffer.from(secret, 'utf8');
  const literal = new Set<string>();
  for (const url of [false, true]) {
    literal.add(bytes.toString(url ? 'base64url' : 'base64'));
    for (const offset of [0, 1, 2]) {
      const inner = base64Inner(bytes, offset, url);
      if (inner) literal.add(inner);
    }
  }
  const parts = [
    [...secret].map(charPattern).join(''),
    ...[...literal].sort((a, b) => b.length - a.length).map(escapeRe),
    anyCase(bytes.toString('hex')),
  ];
  return new RegExp(parts.join('|'), 'g');
}

export class Redactor {
  private secrets = new Map<string, RegExp>();
  private ordered: RegExp[] = [];

  /** Registers a value to scrub from now on. Returns the redactor, for chaining. */
  add(secret: string | null | undefined): this {
    if (!secret || secret.length < MIN_SECRET || this.secrets.has(secret)) return this;
    this.secrets.set(secret, patternFor(secret));
    this.ordered = [...this.secrets.entries()].sort((a, b) => b[0].length - a[0].length).map(([, re]) => re);
    return this;
  }

  get size(): number {
    return this.secrets.size;
  }

  scrub(text: string): string {
    let out = text;
    for (const re of this.ordered) {
      re.lastIndex = 0;
      out = out.replace(re, REDACTED);
    }
    return out;
  }

  /** A deep copy of `value` with every string scrubbed (keys included). Only strings change. */
  scrubDeep<T>(value: T): T {
    const seen = new WeakSet<object>();
    const walk = (v: unknown, depth: number): unknown => {
      if (typeof v === 'string') return this.scrub(v);
      if (v === null || typeof v !== 'object') return v;
      // Too deep or circular: dropped, never passed through unscrubbed.
      if (depth > MAX_DEPTH || seen.has(v)) return '[TRUNCATED]';
      seen.add(v);
      try {
        if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
        if (v instanceof Date) return v;
        if (Buffer.isBuffer(v)) return this.scrub(v.toString('utf8'));
        if (v instanceof Error) return { name: v.name, message: this.scrub(v.message) };
        const o: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(v)) o[this.scrub(k)] = walk(x, depth + 1);
        return o;
      } finally {
        seen.delete(v);
      }
    };
    return walk(value, 0) as T;
  }

  /** `JSON.stringify` of the scrubbed value. */
  stringify(value: unknown): string {
    return JSON.stringify(this.scrubDeep(value ?? null)) ?? 'null';
  }

  /** An Error safe to log, store or rethrow: message and stack scrubbed, name and code kept. */
  scrubError(e: unknown): Error {
    const src = e instanceof Error ? e : new Error(typeof e === 'string' ? e : safeString(e));
    const out = new Error(this.scrub(src.message));
    out.name = src.name;
    out.stack = src.stack ? this.scrub(src.stack) : undefined;
    const code = (src as { code?: unknown }).code;
    if (typeof code === 'string') (out as Error & { code?: string }).code = this.scrub(code);
    const status = (src as { status?: unknown }).status;
    if (typeof status === 'number') (out as Error & { status?: number }).status = status;
    return out;
  }

  /** The scrubbed message of anything thrown. */
  message(e: unknown): string {
    return this.scrubError(e).message;
  }
}

function safeString(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

export type LogSink = (line: string) => void;

export interface Logger {
  log(level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

/** A JSON-lines logger: each entry is scrubbed field by field, then serialized and written. */
export function createLogger(redactor: Redactor, sink: LogSink = (l) => process.stderr.write(l + '\n'), base: Record<string, unknown> = {}): Logger {
  return {
    log(level, msg, data) {
      let line: string;
      try {
        line = redactor.stringify({ at: new Date().toISOString(), level, ...base, msg, ...(data ?? {}) });
      } catch {
        line = redactor.stringify({ at: new Date().toISOString(), level, ...base, msg, data: '[unserializable]' });
      }
      sink(line);
    },
    child(fields) {
      return createLogger(redactor, sink, { ...base, ...fields });
    },
  };
}
