// The scrubber every outward string passes through: log lines, error messages, stored errors and
// webhook payloads, and each request body sent to krnl-serve. It knows every secret the vault holds
// and replaces each one, and the encodings it is most likely to travel in, with a marker.

export const REDACTED = '[REDACTED]';
/** Shorter values are too likely to occur by chance to replace safely. */
const MIN_SECRET = 6;

/** The stretch of base64 that depends only on `secret` when it starts `offset` bytes into a blob. */
function base64Inner(secret: Buffer, offset: number, url: boolean): string | null {
  const enc = Buffer.concat([Buffer.alloc(offset), secret]).toString(url ? 'base64url' : 'base64');
  const start = Math.ceil((8 * offset) / 6);
  const end = Math.floor((8 * (offset + secret.length)) / 6);
  const inner = enc.slice(start, end);
  return inner.length >= 8 ? inner : null;
}

function variantsOf(secret: string): string[] {
  const out = new Set<string>([secret]);
  const bytes = Buffer.from(secret, 'utf8');
  out.add(encodeURIComponent(secret));
  out.add(encodeURIComponent(secret).replace(/%20/g, '+'));
  out.add(JSON.stringify(secret).slice(1, -1));
  out.add(bytes.toString('base64'));
  out.add(bytes.toString('base64').replace(/=+$/, ''));
  out.add(bytes.toString('base64url'));
  out.add(bytes.toString('hex'));
  for (const offset of [0, 1, 2]) {
    for (const url of [false, true]) {
      const inner = base64Inner(bytes, offset, url);
      if (inner) out.add(inner);
    }
  }
  return [...out].filter((v) => v.length >= MIN_SECRET);
}

export class Redactor {
  private secrets = new Set<string>();
  private patterns: string[] = [];

  /** Registers a value to scrub from now on. Returns the redactor, for chaining. */
  add(secret: string | null | undefined): this {
    if (!secret || secret.length < MIN_SECRET || this.secrets.has(secret)) return this;
    this.secrets.add(secret);
    const all = new Set(this.patterns);
    for (const v of variantsOf(secret)) all.add(v);
    this.patterns = [...all].sort((a, b) => b.length - a.length);
    return this;
  }

  get size(): number {
    return this.secrets.size;
  }

  scrub(text: string): string {
    let out = text;
    for (const p of this.patterns) if (out.includes(p)) out = out.split(p).join(REDACTED);
    return out;
  }

  /** A deep copy of `value` with every string scrubbed (keys included). */
  scrubDeep<T>(value: T): T {
    const walk = (v: unknown, depth: number): unknown => {
      if (typeof v === 'string') return this.scrub(v);
      if (depth > 32 || v === null || typeof v !== 'object') return v;
      if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
      if (v instanceof Date) return v;
      const o: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) o[this.scrub(k)] = walk(x, depth + 1);
      return o;
    };
    return walk(value, 0) as T;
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

/** A JSON-lines logger whose every line is scrubbed just before it is written. */
export function createLogger(redactor: Redactor, sink: LogSink = (l) => process.stderr.write(l + '\n'), base: Record<string, unknown> = {}): Logger {
  return {
    log(level, msg, data) {
      let line: string;
      try {
        line = JSON.stringify({ at: new Date().toISOString(), level, ...base, msg, ...(data ?? {}) });
      } catch {
        line = JSON.stringify({ at: new Date().toISOString(), level, ...base, msg, data: '[unserializable]' });
      }
      sink(redactor.scrub(line));
    },
    child(fields) {
      return createLogger(redactor, sink, { ...base, ...fields });
    },
  };
}
