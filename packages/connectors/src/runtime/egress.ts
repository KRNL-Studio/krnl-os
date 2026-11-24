// `ctx.fetch`: the only network a connector gets.
//
// - HTTPS to its declared hosts, on port 443 unless a host is declared with its port.
// - Every address the name resolves to must be public: loopback, private, link-local, CGNAT,
//   multicast, reserved and IPv4-mapped IPv6 addresses are refused. The default transport checks
//   the addresses it actually connects to (in its DNS lookup), so a name cannot be re-pointed
//   between the check and the connection.
// - Redirects are followed by hand and each hop is checked again. A cross-origin redirect is refused
//   while the request carries credentials or a body; every redirect drops credential headers.
// - The default transport uses its own direct agents — never Node's global agents, whatever
//   HTTP(S)_PROXY / NODE_USE_ENV_PROXY say — so no proxy can stand between the check and the socket.
// - Each attempt has its own deadline, which covers reading the whole body (10 MiB cap): the
//   response handed back is already buffered, so a stalled or truncated body is a failed attempt
//   (retried like any other) rather than a surprise for the caller. 429 and 5xx are retried,
//   honouring Retry-After. Discarded bodies are cancelled without ever waiting on them unbounded.
// Plain HTTP to loopback is possible only with `allowLoopbackHttp`, for tests and local setups.

import { lookup as dnsLookup } from 'node:dns';
import { Agent as HttpAgent, request as httpRequest, type AgentOptions } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import { BodyTooLargeError, discardBody, MAX_RESPONSE_BYTES, readBodyCapped } from './http-body.js';
import type { Redactor } from './redact.js';
import { backoffMs, realSleep, retryAfterMs, type Sleep } from './retry.js';

export class EgressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EgressError';
  }
}

export interface ResolvedAddress {
  address: string;
  family: number;
}
/** Resolves a host name to every address it has. */
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export interface EgressOptions {
  hosts: readonly string[];
  redactor: Redactor;
  /** Plain HTTP to 127.0.0.1 / localhost / ::1 — only for tests and explicit local setups. */
  allowLoopbackHttp?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  maxRedirects?: number;
  maxResponseBytes?: number;
  /** Longest wait a Retry-After may ask for before the call just fails. */
  maxRetryAfterMs?: number;
  signal?: AbortSignal;
  /** The transport. Defaults to one that pins connections to checked public addresses. */
  fetchImpl?: typeof fetch;
  /** DNS for the pre-connection check. Defaults to the system resolver. */
  resolve?: Resolver;
  sleep?: Sleep;
  random?: () => number;
}

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);
const CREDENTIAL_HEADER = /^(authorization|proxy-authorization|cookie|x-api-key|api-key|x-auth-token|x-access-token)$|token|secret|signature|session|password|api[-_]?key/i;

// Separate lists: one BlockList holding ::ffff:0:0/96 would also match every IPv4 address.
const BLOCKED_V4 = new BlockList();
const BLOCKED_V6 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED_V4.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  BLOCKED_V6.addSubnet(net, prefix, 'ipv6');
}

/** True for any address a connector must never reach. */
export function isBlockedAddress(address: string): boolean {
  const a = address.replace(/^\[|\]$/g, '').split('%')[0]!;
  const family = isIP(a);
  if (family === 4) return BLOCKED_V4.check(a, 'ipv4');
  if (family === 6) return BLOCKED_V6.check(a, 'ipv6');
  return true;
}

export const systemResolver: Resolver = (hostname) =>
  new Promise((resolve, reject) => dnsLookup(hostname, { all: true, verbatim: true }, (err, addrs) => (err ? reject(err) : resolve(addrs))));

/** A DNS lookup for sockets that refuses to hand back a blocked address. */
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true, verbatim: true }, (err, addrs) => {
    if (err) return callback(err, '', 0);
    const list = addrs as ResolvedAddress[];
    const bad = list.find((a) => isBlockedAddress(a.address));
    if (bad || list.length === 0) {
      const e = Object.assign(new EgressError(`${hostname} resolves to an address connectors may not reach`), { code: 'EBLOCKED' });
      return callback(e as NodeJS.ErrnoException, '', 0);
    }
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: ResolvedAddress[]) => void)(null, list);
    callback(null, list[0]!.address, list[0]!.family);
  });
};

// Direct agents of our own: `proxyEnv: {}` (Node ≥ 24) says "no proxy" explicitly, and on Node 22
// a fresh agent never reads proxy variables anyway. Every socket goes through `guardedLookup`.
const DIRECT: AgentOptions & { proxyEnv?: Record<string, string> } = { keepAlive: false, lookup: guardedLookup, proxyEnv: {} };
export const directAgents = Object.freeze({ http: new HttpAgent(DIRECT), https: new HttpsAgent(DIRECT) });

/** fetch over node:http(s) and our direct agents, connecting only to addresses `guardedLookup` approved. */
export const pinnedFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((v, k) => (headers[k] = v));
  headers['accept-encoding'] = 'identity';
  const body = init.body == null ? undefined : typeof init.body === 'string' ? init.body : Buffer.from(init.body as ArrayBuffer);
  const method = (init.method ?? 'GET').toUpperCase();
  return new Promise<Response>((resolve, reject) => {
    const https = url.protocol === 'https:';
    const req = (https ? httpsRequest : httpRequest)(
      url,
      { method, headers, signal: init.signal ?? undefined, lookup: guardedLookup, agent: https ? directAgents.https : directAgents.http },
      (res) => {
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) v.forEach((x) => h.append(k, x));
          else if (v != null) h.set(k, String(v));
        }
        const status = res.statusCode ?? 502;
        const empty = method === 'HEAD' || [204, 205, 304].includes(status);
        if (empty) res.resume();
        resolve(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), { status, statusText: res.statusMessage, headers: h }));
      },
    );
    req.on('error', reject);
    req.end(method === 'GET' || method === 'HEAD' ? undefined : body);
  });
}) as typeof fetch;

interface HostRule {
  host: string;
  port: number;
}

function parseHostRule(entry: string): HostRule {
  const m = /^(\*\.)?([a-z0-9.-]+|\[[0-9a-f:]+\])(?::(\d{1,5}))?$/i.exec(entry.trim());
  if (!m) throw new EgressError(`Invalid host entry: ${entry}`);
  return { host: ((m[1] ?? '') + m[2]!).toLowerCase(), port: m[3] ? Number(m[3]) : 443 };
}

export function hostAllowed(hostname: string, hosts: readonly string[], port = 443): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return hosts.some((entry) => {
    const rule = parseHostRule(entry);
    if (rule.port !== port) return false;
    if (rule.host.startsWith('*.')) return h.endsWith(rule.host.slice(1)) && h.length > rule.host.length - 1;
    return h === rule.host;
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
  const loopback = LOOPBACK_NAMES.has(url.hostname);
  if (allowLoopbackHttp && loopback && hosts.some((h) => LOOPBACK_NAMES.has(parseHostRule(h).host))) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new EgressError(`Protocol ${url.protocol} is not allowed`);
    return url;
  }
  if (url.protocol !== 'https:') throw new EgressError(`Only HTTPS is allowed (${url.host})`);
  const port = url.port ? Number(url.port) : 443;
  if (!hostAllowed(url.hostname, hosts, port)) {
    throw new EgressError(port === 443 ? `Host ${url.hostname} is not in this connector's hosts` : `Port ${port} on ${url.hostname} is not allowed`);
  }
  return url;
}

/** Refuses a host whose name resolves (or literally is) a blocked address. */
async function assertPublic(url: URL, resolve: Resolver): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolve(host).catch(() => [] as ResolvedAddress[]);
  if (addrs.length === 0) throw new EgressError(`Could not resolve ${url.hostname}`);
  if (addrs.some((a) => isBlockedAddress(a.address))) throw new EgressError(`${url.hostname} resolves to an address connectors may not reach`);
}

function stripCredentials(headers: Headers): Headers {
  const out = new Headers();
  headers.forEach((v, k) => {
    if (!CREDENTIAL_HEADER.test(k)) out.set(k, v);
  });
  return out;
}

function hasCredentials(headers: Headers): boolean {
  let found = false;
  headers.forEach((_v, k) => (found ||= CREDENTIAL_HEADER.test(k)));
  return found;
}

/** Resolves with `p`, or rejects as soon as `signal` aborts. */
function raced<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new EgressError('The request was aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new EgressError('The request timed out or was aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export function createEgressFetch(opts: EgressOptions): typeof fetch {
  const doFetch = opts.fetchImpl ?? pinnedFetch;
  const resolve = opts.resolve ?? systemResolver;
  const sleep = opts.sleep ?? realSleep;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const maxRetries = opts.maxRetries ?? 3;
  const maxRedirects = opts.maxRedirects ?? 5;
  const maxWait = opts.maxRetryAfterMs ?? 120_000;
  const maxBytes = opts.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  for (const h of opts.hosts) parseHostRule(h);

  const guarded = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const outer = [opts.signal, init.signal].filter((s): s is AbortSignal => !!s);
    const caller = outer.length ? AbortSignal.any(outer) : new AbortController().signal;
    const attemptSignal = () => AbortSignal.any([AbortSignal.timeout(timeoutMs), ...outer]);

    const req = input instanceof Request ? input : null;
    let url = checkUrl(req ? req.url : input instanceof URL ? input : String(input), opts.hosts, opts.allowLoopbackHttp);
    let method = (init.method ?? req?.method ?? 'GET').toUpperCase();
    let headers = new Headers(init.headers ?? req?.headers);
    // The deadline starts before anything is read, the request body included.
    let body: BodyInit | undefined = init.body ?? (req && method !== 'GET' && method !== 'HEAD' ? await raced(req.arrayBuffer(), attemptSignal()) : undefined);
    if (body && typeof (body as ReadableStream).getReader === 'function') {
      throw new EgressError('Streaming request bodies are not supported');
    }
    const loopbackMode = () => !!opts.allowLoopbackHttp && LOOPBACK_NAMES.has(url.hostname);
    const retryable = () => SAFE_METHODS.has(method);

    let redirects = 0;
    for (let attempt = 0; ; attempt++) {
      const signal = attemptSignal();
      let res: Response;
      try {
        if (!loopbackMode()) await raced(assertPublic(url, resolve), signal);
        res = await doFetch(url, { ...init, method, headers, body, signal, redirect: 'manual' });
      } catch (e) {
        if (e instanceof EgressError) throw e;
        if (caller.aborted) throw new EgressError(`Request to ${url.host} was aborted`);
        if ((e as { code?: string })?.code === 'EBLOCKED' || (e as { cause?: { code?: string } })?.cause?.code === 'EBLOCKED') {
          throw new EgressError(`${url.hostname} resolves to an address connectors may not reach`);
        }
        if (attempt < maxRetries && retryable()) {
          await sleep(backoffMs(attempt, 500, 10_000, opts.random), caller);
          continue;
        }
        if (signal.aborted) throw new EgressError(`Request to ${url.host} timed out`);
        throw new EgressError(`Request to ${url.host} failed: ${opts.redactor.message(e)}`);
      }
      if (res.status >= 300 && res.status < 400 && res.headers.has('location')) {
        await discardBody(res);
        if (++redirects > maxRedirects) throw new EgressError('Too many redirects');
        const next = checkUrl(new URL(res.headers.get('location')!, url), opts.hosts, opts.allowLoopbackHttp);
        // Judged on the request as sent, before any 301/302/303 turns it into a GET (including any explicit body on GET/HEAD).
        const hadBody = body !== undefined;
        if (next.origin !== url.origin && (hasCredentials(headers) || hadBody)) {
          throw new EgressError(`Refusing a redirect to ${next.host} with credentials or a body`);
        }
        headers = stripCredentials(headers);
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
          method = 'GET';
          body = undefined;
        }
        url = next;
        attempt = -1;
        continue;
      }
      // Enforce declared Content-Length before deciding to retry (an oversized 503 is never retried).
      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) {
        await discardBody(res);
        throw new BodyTooLargeError(maxBytes);
      }
      if (RETRY_STATUS.has(res.status) && attempt < maxRetries && (res.status === 429 || retryable())) {
        const asked = retryAfterMs(res.headers.get('retry-after'));
        if (!(asked !== null && asked > maxWait)) {
          await discardBody(res);
          await sleep(asked ?? backoffMs(attempt, 500, 30_000, opts.random), caller);
          continue;
        }
      }
      // The whole body, inside this attempt's deadline and the byte cap.
      let bytes: Buffer;
      try {
        bytes = await readBodyCapped(res, maxBytes, signal);
      } catch (e) {
        if (e instanceof BodyTooLargeError) throw e;
        if (caller.aborted) throw new EgressError(`Request to ${url.host} was aborted`);
        if (attempt < maxRetries && retryable()) {
          await sleep(backoffMs(attempt, 500, 10_000, opts.random), caller);
          continue;
        }
        throw new EgressError(`Reading the response from ${url.host} ${signal.aborted ? 'timed out' : 'failed'}`);
      }
      const nullBody = method === 'HEAD' || [101, 103, 204, 205, 304].includes(res.status);
      return new Response(nullBody ? null : new Uint8Array(bytes), { status: res.status, statusText: res.statusText, headers: res.headers });
    }
  };
  return guarded as typeof fetch;
}
