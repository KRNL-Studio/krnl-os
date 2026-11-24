// The sidecar's one line to KRNL OS: `POST {KRNL_URL}/api/agent` as the workspace's Connectors agent.
// Every body is scrubbed for vault secrets before it leaves; 429 waits as long as krnl-serve asks
// (Retry-After, or the "try again in Ns" it says), 5xx and network failures back off and retry.
// Retrying is safe because everything the sidecar writes is idempotent (row keys, alert keys).

import type { Redactor } from './redact.js';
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

  async call<T = unknown>(action: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    const { redactor } = this.opts;
    const doFetch = this.opts.fetchImpl ?? fetch;
    const sleep = this.opts.sleep ?? realSleep;
    const maxRetries = this.opts.maxRetries ?? 5;
    const maxWait = this.opts.maxRetryAfterMs ?? 120_000;
    // Scrubbed once, before any attempt: a secret never reaches krnl-serve, even inside row values.
    const body = redactor.scrub(JSON.stringify({ agent: this.agent, action, args }));

    for (let attempt = 0; ; attempt++) {
      const signals = [AbortSignal.timeout(this.opts.timeoutMs ?? 30_000)];
      if (signal) signals.push(signal);
      let res: Response;
      try {
        res = await doFetch(this.endpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.opts.workspaceKey}`, 'content-type': 'application/json' },
          body,
          signal: AbortSignal.any(signals),
        });
      } catch (e) {
        if (signal?.aborted || attempt >= maxRetries) throw new KrnlError('network', `krnl-serve unreachable: ${redactor.message(e)}`, 0);
        await sleep(backoffMs(attempt, 500, 30_000, this.opts.random), signal);
        continue;
      }
      const text = await res.text();
      let parsed: { result?: unknown; error?: { code?: string; message?: string } | string } = {};
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        // Not JSON: a proxy page, most likely. Treated by status below.
      }
      const err = typeof parsed.error === 'string' ? { code: parsed.error, message: parsed.error } : parsed.error;
      if (res.ok && !err) return parsed.result as T;

      const message = redactor.scrub(err?.message ?? `HTTP ${res.status}`);
      const code = err?.code ?? `http_${res.status}`;
      if (res.status === 429 || code === 'rate_limited') {
        const asked = retryAfterMs(res.headers.get('retry-after')) ?? saidWait(message);
        if (attempt < maxRetries && (asked === null || asked <= maxWait)) {
          await sleep(asked ?? backoffMs(attempt, 1000, 60_000, this.opts.random), signal);
          continue;
        }
      } else if (res.status >= 500 && attempt < maxRetries) {
        await sleep(backoffMs(attempt, 500, 30_000, this.opts.random), signal);
        continue;
      }
      throw new KrnlError(code, `${action}: ${message}`, res.status);
    }
  }
}

/** krnl-serve's 429 says "try again in Ns" rather than sending Retry-After. */
function saidWait(message: string): number | null {
  const m = /try again in (\d+(?:\.\d+)?)\s*s/i.exec(message);
  return m ? Math.round(Number(m[1]) * 1000) : null;
}
