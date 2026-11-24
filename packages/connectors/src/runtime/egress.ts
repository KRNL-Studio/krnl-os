// `ctx.fetch`: the only network a connector gets. HTTPS to its declared hosts, nothing else.
// Redirects are followed by hand so each hop is checked against the allowlist too; requests are
// bounded by a timeout; 429 and 5xx are retried, honouring Retry-After.

import type { Redactor } from './redact.js';
import { backoffMs, realSleep, retryAfterMs, type Sleep } from './retry.js';

export class EgressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EgressError';
  }
}

export interface EgressOptions {
  hosts: readonly string[];
  redactor: Redactor;
  /** Plain HTTP to 127.0.0.1 / localhost / ::1 — only for tests and explicit local setups. */
  allowLoopbackHttp?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  maxRedirects?: number;
  /** Longest wait a Retry-After may ask for before the call just fails. */
  maxRetryAfterMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  sleep?: Sleep;
  random?: () => number;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);

export function hostAllowed(hostname: string, hosts: readonly string[]): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return hosts.some((pattern) => {
    const p = pattern.toLowerCase();
    if (p.startsWith('*.')) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
    return h === p;
  });
}

export function checkUrl(raw: string | URL, hosts: readonly string[], allowLoopbackHttp = false): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new EgressError('Invalid URL');
  }
  if (url.username || url.password) throw new EgressError('Credentials in URLs are not allowed');
  const loopback = LOOPBACK.has(url.hostname);
  if (url.protocol === 'http:') {
    if (!(allowLoopbackHttp && loopback)) throw new EgressError(`Only HTTPS is allowed (${url.host})`);
  } else if (url.protocol !== 'https:') {
    throw new EgressError(`Protocol ${url.protocol} is not allowed`);
  }
  if (!hostAllowed(url.hostname, hosts) && !(allowLoopbackHttp && loopback && hosts.some((h) => LOOPBACK.has(h)))) {
    throw new EgressError(`Host ${url.hostname} is not in this connector's hosts`);
  }
  return url;
}

export function createEgressFetch(opts: EgressOptions): typeof fetch {
  const doFetch = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? realSleep;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const maxRetries = opts.maxRetries ?? 3;
  const maxRedirects = opts.maxRedirects ?? 5;
  const maxWait = opts.maxRetryAfterMs ?? 120_000;

  const guarded = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const req = input instanceof Request ? input : null;
    let url = checkUrl(req ? req.url : input instanceof URL ? input : String(input), opts.hosts, opts.allowLoopbackHttp);
    let method = (init.method ?? req?.method ?? 'GET').toUpperCase();
    let headers = new Headers(init.headers ?? req?.headers);
    let body = init.body ?? (req && method !== 'GET' && method !== 'HEAD' ? await req.arrayBuffer() : undefined);
    if (body && typeof (body as ReadableStream).getReader === 'function') {
      throw new EgressError('Streaming request bodies are not supported');
    }
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (opts.signal) signals.push(opts.signal);
    if (init.signal) signals.push(init.signal);
    const signal = AbortSignal.any(signals);

    let redirects = 0;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await doFetch(url, { ...init, method, headers, body, signal, redirect: 'manual' });
      } catch (e) {
        if (signal.aborted) throw new EgressError(`Request to ${url.host} timed out or was aborted`);
        if (attempt < maxRetries && SAFE_METHODS.has(method)) {
          await sleep(backoffMs(attempt, 500, 10_000, opts.random), signal);
          continue;
        }
        throw new EgressError(`Request to ${url.host} failed: ${opts.redactor.message(e)}`);
      }
      if (res.status >= 300 && res.status < 400 && res.headers.has('location')) {
        if (++redirects > maxRedirects) throw new EgressError('Too many redirects');
        const next = checkUrl(new URL(res.headers.get('location')!, url), opts.hosts, opts.allowLoopbackHttp);
        if (next.host !== url.host) {
          headers = new Headers(headers);
          headers.delete('authorization');
          headers.delete('cookie');
        }
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
          method = 'GET';
          body = undefined;
        }
        url = next;
        attempt = -1;
        continue;
      }
      if (RETRY_STATUS.has(res.status) && attempt < maxRetries && (res.status === 429 || SAFE_METHODS.has(method))) {
        const asked = retryAfterMs(res.headers.get('retry-after'));
        if (asked !== null && asked > maxWait) return res;
        await res.body?.cancel().catch(() => {});
        await sleep(asked ?? backoffMs(attempt, 500, 30_000, opts.random), signal);
        continue;
      }
      return res;
    }
  };
  return guarded as typeof fetch;
}
