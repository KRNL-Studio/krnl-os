// The sidecar's one line to KRNL OS: `POST {KRNL_URL}/api/agent` as the workspace's Connectors agent.
// Every body is scrubbed for vault secrets before it leaves; 429 waits as long as krnl-serve asks
// (Retry-After, or the "try again in Ns" it says), 5xx and network failures back off and retry.
// Retrying is safe because everything the sidecar writes is idempotent (row keys, alert keys).

import type { Redactor } from './redact.js';
import { BodyTooLargeError, discardBody, MAX_RESPONSE_BYTES, readBodyCapped } from './http-body.js';
import { backoffMs, realSleep, retryAfterMs, type Sleep } from './retry.js';

export class KrnlError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'KrnlError';
  }
}

export interface KrnlClientOptions {
  url: string;
  workspaceKey: string;
  agent?: string;
  redactor: Redactor;
  fetchImpl?: typeof fetch;
  sleep?: Sleep;
  random?: () => number;
  maxRetries?: number;
  timeoutMs?: number;
  /** The longest single wait a 429 may ask for; longer and the call fails instead. */
  maxRetryAfterMs?: number;
  maxResponseBytes?: number;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function agentEndpoint(base: string): string {
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw new Error('KRNL URL is not a valid URL');
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) {
    throw new Error('KRNL URL must be https (plain http only to this machine)');
  }
  if (u.username || u.password) throw new Error('KRNL URL must not carry credentials');
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}/api/agent`;
}

export class KrnlClient {
  readonly endpoint: string;
  readonly agent: string;
  private readonly opts: KrnlClientOptions;

  constructor(opts: KrnlClientOptions) {
    this.endpoint = agentEndpoint(opts.url);
    this.agent = opts.agent ?? 'Connectors';
    this.opts = opts;
    opts.redactor.add(opts.workspaceKey);
  }

  /**
   * One action. `idempotent: false` (for a write krnl-serve cannot deduplicate, such as a `post` without a `dedupe_key`) never resends
   * a request that may have landed: only a 429, which krnl-serve answers before doing anything, is
   * retried; a network failure or a 5xx fails the call at once.
   */
  async call<T = unknown>(action: string, args: Record<string, unknown> = {}, signal?: AbortSignal, opts: { idempotent?: boolean } = {}): Promise<T> {
    const { redactor } = this.opts;
    const replayable = opts.idempotent !== false;
    const doFetch = this.opts.fetchImpl ?? fetch;
    const sleep = this.opts.sleep ?? realSleep;
    const maxRetries = this.opts.maxRetries ?? 5;
    const maxWait = this.opts.maxRetryAfterMs ?? 120_000;
    // Scrubbed field by field, once, before any attempt: a secret never reaches krnl-serve, even
    // inside row values — and numbers are never touched.
    const body = redactor.stringify({ agent: this.agent, action, args });

    for (let attempt = 0; ; attempt++) {
      const signals = [AbortSignal.timeout(this.opts.timeoutMs ?? 30_000)];
      if (signal) signals.push(signal);
      const deadline = AbortSignal.any(signals);
      let res: Response;
      let raw: Buffer;
      try {
        res = await doFetch(this.endpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.opts.workspaceKey}`, 'content-type': 'application/json', accept: 'application/json' },
          body,
          signal: deadline,
          // A redirect from /api/agent is never followed: not to a login page, not to another origin.
          redirect: 'manual',
        });
        if (res.status >= 300 && res.status < 400) {
          await discardBody(res);
          throw new KrnlError('redirect', `${action}: krnl-serve answered with a redirect (${res.status}); check the KRNL URL`, res.status);
        }
        // Read inside the same deadline and retry: a stalled or oversized body is a failed attempt.
        raw = await readBodyCapped(res, this.opts.maxResponseBytes ?? MAX_RESPONSE_BYTES, deadline);
      } catch (e) {
        if (e instanceof KrnlError) throw e;
        if (e instanceof BodyTooLargeError) throw new KrnlError('too_large', `${action}: ${e.message}`, 0);
        if (signal?.aborted || attempt >= maxRetries || !replayable) throw new KrnlError('network', `krnl-serve unreachable: ${redactor.message(e)}`, 0);
        await sleep(backoffMs(attempt, 500, 30_000, this.opts.random), signal);
        continue;
      }
      const envelope = parseEnvelope(raw, res.headers.get('content-type'));
      if (!envelope) {
        // Not krnl-serve's envelope: a proxy page or a captive portal. Retried only as a 5xx.
        if (res.status >= 500 && attempt < maxRetries && replayable) {
          await sleep(backoffMs(attempt, 500, 30_000, this.opts.random), signal);
          continue;
        }
        throw new KrnlError('bad_response', `${action}: krnl-serve answered ${res.status} without a result or error envelope`, res.status);
      }
      const err = envelope.error;
      if (res.ok && !err) return envelope.result as T;

      const message = redactor.scrub(err?.message ?? `HTTP ${res.status}`);
      const code = err?.code ?? `http_${res.status}`;
      if (res.status === 429 || code === 'rate_limited') {
        const asked = retryAfterMs(res.headers.get('retry-after')) ?? saidWait(message);
        if (attempt < maxRetries && (asked === null || asked <= maxWait)) {
          await sleep(asked ?? backoffMs(attempt, 1000, 60_000, this.opts.random), signal);
          continue;
        }
      } else if (res.status >= 500 && attempt < maxRetries && replayable) {
        await sleep(backoffMs(attempt, 500, 30_000, this.opts.random), signal);
        continue;
      }
      throw new KrnlError(code, `${action}: ${message}`, res.status);
    }
  }
}

interface Envelope {
  result?: unknown;
  error?: { code?: string; message?: string };
}

/** `{ result }` or `{ error }` as JSON, or null for anything else. */
function parseEnvelope(raw: Buffer, contentType: string | null): Envelope | null {
  if (contentType && !/\bjson\b/i.test(contentType)) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if ('error' in o && o.error != null) {
    const e = o.error;
    if (typeof e === 'string') return { error: { code: e, message: e } };
    if (typeof e === 'object') {
      const eo = e as Record<string, unknown>;
      return { error: { code: typeof eo.code === 'string' ? eo.code : undefined, message: typeof eo.message === 'string' ? eo.message : undefined } };
    }
    return { error: {} };
  }
  if ('result' in o) return { result: o.result };
  return null;
}

/** krnl-serve's 429 says "try again in Ns" rather than sending Retry-After. */
function saidWait(message: string): number | null {
  const m = /try again in (\d+(?:\.\d+)?)\s*s/i.exec(message);
  return m ? Math.round(Number(m[1]) * 1000) : null;
}
