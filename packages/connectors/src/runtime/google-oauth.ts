// Google OAuth 2.0 for the Google connectors (gmail, calendar), with a client you bring yourself: a
// "Desktop app" OAuth client from your own Google Cloud project. Its client_id, client_secret and
// the refresh token live in the vault under each connector's name; nothing here writes them anywhere
// else, and no error ever quotes them or what Google answered.
//
// - `startGooglePkceFlow` is the one-time sign-in: an ephemeral listener on 127.0.0.1 (port 0), an
//   S256 PKCE challenge, a random `state` compared in constant time, and the code exchanged at
//   oauth2.googleapis.com over the egress-checked fetch. The listener takes exactly `GET /callback`
//   (raw path, plus a query) with a single `Host: 127.0.0.1:<port>` header only, refuses requests
//   with too many headers (431), answers with fixed HTML (never echoing the query), and is closed as
//   soon as the callback's response is flushed — before the code exchange — or however the flow ends.
//   A browser opener that hangs never holds it open: the timeout and the abort signal race it.
// - Least privilege: one flow per connector, each asking for that connector's scope alone. The
//   granted scope is checked on the exchange and on every refresh: anything narrower, or any scope
//   that was not asked for, fails closed.
// - `GoogleTokenSource` turns the refresh token into short-lived access tokens through `ctx.fetch`
//   (so the allowlist, DNS pinning, byte cap, timeout and scrubbing all apply). Tokens are cached in
//   memory only, per (connector, scopes, credential), against the monotonic clock, refreshed 60s
//   early; concurrent callers share one refresh, and each caller's own signal still aborts its wait.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SyncContext } from '../sdk.js';
import { createEgressFetch } from './egress.js';
import { discardBody, readBodyCapped } from './http-body.js';
import { Redactor } from './redact.js';

export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_HOST = 'oauth2.googleapis.com';
/** The narrowest scope each Google connector needs. */
export const GOOGLE_SCOPES = Object.freeze({
  gmail: 'https://www.googleapis.com/auth/gmail.readonly',
  calendar: 'https://www.googleapis.com/auth/calendar.app.created',
} as const);
export type GoogleConnectorId = keyof typeof GOOGLE_SCOPES;
/** Read-only access to the calendar list: Calendar needs it to find a calendar a lost create made. */
export const CALENDARLIST_READONLY_SCOPE = 'https://www.googleapis.com/auth/calendar.calendarlist.readonly';
/**
 * The exact scope set each Google connector asks for, and accepts — nothing more, nothing less.
 * Calendar: app-created calendars (create, events) plus the calendar list (lost-response recovery),
 * which `calendar.app.created` alone does not cover.
 */
export const GOOGLE_CONNECTOR_SCOPES: Readonly<Record<GoogleConnectorId, readonly string[]>> = Object.freeze({
  gmail: Object.freeze([GOOGLE_SCOPES.gmail]),
  calendar: Object.freeze([GOOGLE_SCOPES.calendar, CALENDARLIST_READONLY_SCOPE]),
});
/** The vault names every Google connector declares. `client_secret` is read only when `useClientSecret`. */
export const GOOGLE_SECRETS = Object.freeze(['client_id', 'client_secret', 'refresh_token'] as const);
/** Refresh this long before Google says a token expires. */
export const REFRESH_EARLY_MS = 60_000;
const MAX_TOKEN_BODY = 64 * 1024;
const TOKEN = /^[\x21-\x7e]{10,4096}$/;
const ERROR_CODE = /^[a-z_]{1,64}$/;
/** Requests to the loopback listener with more headers than this are refused (431). */
export const MAX_CALLBACK_HEADERS = 64;
const CALLBACK_REQUEST_TIMEOUT_MS = 10_000;

/**
 * Checks what Google granted against what was asked for: every scope present, and nothing else
 * (a refresh token minted for a broader scope is never used). Throws a fixed message otherwise.
 */
export function checkGrantedScopes(scope: unknown, wanted: readonly string[], what: string): void {
  if (typeof scope !== 'string' || scope.length > 4096) throw new GoogleOAuthError(`Google did not say which scopes it granted during ${what}: sign in again with \`krnl-connectors oauth google\``);
  const granted = new Set(scope.split(/\s+/).filter(Boolean));
  const missing = wanted.filter((s) => !granted.has(s));
  if (missing.length) throw new GoogleOAuthError(`Google did not grant every scope asked for during ${what} (missing: ${missing.join(', ')}): sign in again and allow them all`);
  const extra = [...granted].filter((s) => !wanted.includes(s));
  if (extra.length) {
    const named = extra.filter((s) => /^https:\/\/www\.googleapis\.com\/auth\/[a-z.]{1,64}$/.test(s));
    throw new GoogleOAuthError(
      `Google granted more than this connector needs during ${what}${named.length ? ` (${named.join(', ')})` : ''}: run \`krnl-connectors oauth google\` again, which signs each connector in with its own scope`,
    );
  }
}

export class GoogleOAuthError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'GoogleOAuthError';
  }
}

/** A PKCE pair: a 43-character base64url verifier and its S256 challenge. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier, 'ascii').digest('base64url') };
}

/** Constant-time equality of two strings, false on any length difference. */
export function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

export const INVALID_GRANT_HINT =
  'Google refused the refresh token (invalid_grant): it was revoked, it expired, or the OAuth app is still in "Testing" mode, ' +
  'where Google expires refresh tokens after 7 days. Set the app to "In production" on the OAuth consent screen, then run ' +
  '`krnl-connectors oauth google` again.';

/** The token endpoint's answer, parsed by hand into the fields we use. Never quotes the body. */
async function tokenResponse(res: Response, what: string): Promise<Record<string, unknown>> {
  if (!res.ok) {
    let code: string | undefined;
    if (res.status === 400 || res.status === 401) {
      // Only Google's error code is kept, and only if it is plainly a code; its description is dropped.
      try {
        const body = JSON.parse((await readBodyCapped(res, MAX_TOKEN_BODY)).toString('utf8')) as { error?: unknown };
        if (typeof body?.error === 'string' && ERROR_CODE.test(body.error)) code = body.error;
      } catch {
        // Not JSON: the status alone.
      }
    } else {
      await discardBody(res);
    }
    if (code === 'invalid_grant') throw new GoogleOAuthError(INVALID_GRANT_HINT, code);
    if (code === 'invalid_client' || code === 'unauthorized_client') {
      throw new GoogleOAuthError(`Google refused the OAuth client during ${what} (${code}): check client_id and client_secret, and useClientSecret`, code);
    }
    throw new GoogleOAuthError(`Google's token endpoint answered ${res.status} during ${what}${code ? ` (${code})` : ''}`, code);
  }
  let body: unknown;
  try {
    body = JSON.parse((await readBodyCapped(res, MAX_TOKEN_BODY)).toString('utf8'));
  } catch {
    throw new GoogleOAuthError(`Google's token endpoint did not answer valid JSON during ${what}`);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new GoogleOAuthError(`Google's token endpoint answered something unexpected during ${what}`);
  return body as Record<string, unknown>;
}

const form = (fields: Record<string, string | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) p.set(k, v);
  return p.toString();
};

// ---- the one-time sign-in ----

export interface PkceFlowOptions {
  clientId: string;
  /** Google's Desktop clients have one (it is not confidential there); leave it out for clients that do not. */
  clientSecret?: string;
  scopes: readonly string[];
  /** Shows the consent URL (the CLI prints it). The flow waits for the browser to come back. */
  openUrl(url: string): void | Promise<void>;
  /** The transport for the code exchange; it is wrapped in the egress checks either way. */
  fetchImpl?: typeof fetch;
  resolve?: Parameters<typeof createEgressFetch>[0]['resolve'];
  /** How long to wait for the browser. Default 5 minutes. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Called once the listener is up (tests). */
  onListening?(port: number): void;
}

export interface PkceFlowResult {
  refreshToken: string;
  /** The scopes Google granted, space separated. */
  scope: string;
}

const CALLBACK_HTML =
  '<!doctype html><meta charset="utf-8"><title>KRNL connectors</title>' +
  '<body style="font-family:system-ui;margin:3rem"><h1>Signed in</h1><p>You can close this window and return to the terminal.</p></body>';
const REFUSED_HTML = '<!doctype html><meta charset="utf-8"><title>KRNL connectors</title><body style="font-family:system-ui;margin:3rem"><h1>Not accepted</h1></body>';

/**
 * Calls `flushed` once the response was fully handed off ('finish'), or `dropped` if the socket
 * closed before that ('close' while not `writableFinished`) — a dropped socket is never a delivered
 * page. Exactly one of them runs.
 */
export function onFlushed(res: Pick<ServerResponse, 'once' | 'writableFinished'>, flushed: () => void, dropped: () => void): void {
  let done = false;
  res.once('finish', () => {
    if (done) return;
    done = true;
    flushed();
  });
  res.once('close', () => {
    if (done || res.writableFinished) return;
    done = true;
    dropped();
  });
}

function reply(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    connection: 'close',
  });
  res.end(html);
}

/**
 * Runs the loopback PKCE sign-in and exchanges the code for a refresh token. Every secret it
 * touches (the code, the verifier, the client secret, the tokens) is known to its scrubber, so even
 * a transport error cannot carry one out.
 */
export async function startGooglePkceFlow(opts: PkceFlowOptions): Promise<PkceFlowResult> {
  if (!opts.clientId || !/^[\x21-\x7e]{6,512}$/.test(opts.clientId)) throw new GoogleOAuthError('The OAuth client_id is not valid');
  if (opts.scopes.length === 0) throw new GoogleOAuthError('No scopes were asked for');
  const redactor = new Redactor().add(opts.clientSecret);
  const { verifier, challenge } = pkcePair();
  const state = randomBytes(32).toString('base64url');
  redactor.add(verifier).add(state);

  let server: Server | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    let settle!: { ok(code: string): void; fail(e: Error): void };
    const codePromise = new Promise<string>((resolve, reject) => (settle = { ok: resolve, fail: reject }));
    codePromise.catch(() => {});
    let port = 0;
    let done = false;

    const onRequest = (req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      // Counted on the raw list: Node keeps only the first of repeated Host headers.
      if (req.rawHeaders.length / 2 > MAX_CALLBACK_HEADERS) return reply(res, 431, REFUSED_HTML);
      const hosts: string[] = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i]!.toLowerCase() === 'host') hosts.push(req.rawHeaders[i + 1]!);
      // DNS rebinding and stray local requests: one Host header, exactly the redirect URI's origin.
      if (hosts.length !== 1 || hosts[0] !== `127.0.0.1:${port}`) return reply(res, 400, REFUSED_HTML);
      if (req.method !== 'GET') return reply(res, 405, REFUSED_HTML);
      // The raw request target, not a normalized URL: `/callback` exactly, then an optional query.
      const target = req.url ?? '';
      const q = target.indexOf('?');
      if ((q === -1 ? target : target.slice(0, q)) !== '/callback') return reply(res, 404, REFUSED_HTML);
      let url: URL;
      try {
        url = new URL(target, `http://127.0.0.1:${port}`);
      } catch {
        return reply(res, 400, REFUSED_HTML);
      }
      if (done) return reply(res, 410, REFUSED_HTML);
      // Without the right state nothing counts — not even an error — so a stray request cannot end the flow.
      const got = url.searchParams.get('state') ?? '';
      if (!sameString(got, state)) return reply(res, 400, REFUSED_HTML);
      const error = url.searchParams.get('error');
      if (error !== null) {
        done = true;
        const code = ERROR_CODE.test(error) ? error : 'error';
        const denied = new GoogleOAuthError(`Google sign-in did not complete (${code})`, code);
        // Settled once the page is flushed ('finish'), or when the socket drops first.
        onFlushed(
          res,
          () => settle.fail(denied),
          () => settle.fail(denied),
        );
        return reply(res, 200, REFUSED_HTML);
      }
      const code = url.searchParams.get('code');
      if (!code || code.length > 2048 || !/^[\x21-\x7e]+$/.test(code)) return reply(res, 400, REFUSED_HTML);
      done = true;
      redactor.add(code);
      // The flow goes on (and the listener closes) once the browser has its whole page ('finish').
      // A socket that drops before that is not a delivered page: the sign-in fails, to be run again.
      onFlushed(
        res,
        () => settle.ok(code),
        () => settle.fail(new GoogleOAuthError('The browser disconnected before the sign-in page was delivered: run the sign-in again')),
      );
      reply(res, 200, CALLBACK_HTML);
    };

    server = createServer(
      {
        requestTimeout: CALLBACK_REQUEST_TIMEOUT_MS,
        headersTimeout: 5_000,
        keepAliveTimeout: 1_000,
        maxHeaderSize: 16 * 1024,
        // Timeouts are only enforced when connections are checked: check often enough to honor them.
        connectionsCheckingInterval: 1_000,
      },
      onRequest,
    );
    server.maxConnections = 16;
    // 0 = Node does not silently drop headers past a count (which could hide a second Host); the
    // handler refuses too many itself, with 431.
    server.maxHeadersCount = 0;
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => {
        server!.off('error', reject);
        resolve();
      });
    });
    port = (server.address() as AddressInfo).port;
    opts.onListening?.(port);
    const redirectUri = `http://127.0.0.1:${port}/callback`;

    const timeoutMs = opts.timeoutMs ?? 5 * 60_000;
    timer = setTimeout(() => settle.fail(new GoogleOAuthError('Timed out waiting for the Google sign-in to finish')), timeoutMs);
    timer.unref?.();
    if (opts.signal) {
      onAbort = () => settle.fail(new GoogleOAuthError('The Google sign-in was cancelled'));
      if (opts.signal.aborted) onAbort();
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    const auth = new URL(GOOGLE_AUTH_URL);
    auth.search = form({
      client_id: opts.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: opts.scopes.join(' '),
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      // A refresh token, every time: without prompt=consent a repeat sign-in returns none.
      access_type: 'offline',
      prompt: 'consent',
    });
    // Not awaited: an opener that hangs must not outlive the timeout or the abort.
    Promise.resolve()
      .then(() => opts.openUrl(auth.toString()))
      .catch((e: unknown) => settle.fail(e instanceof GoogleOAuthError ? e : new GoogleOAuthError('Could not show the Google sign-in URL')));
    const code = await codePromise;
    // The listener's job is done: close it before talking to Google.
    clearTimeout(timer);
    await closeServer(server);
    server = undefined;

    const fetchToken = createEgressFetch({ hosts: [GOOGLE_TOKEN_HOST], redactor, fetchImpl: opts.fetchImpl, resolve: opts.resolve, signal: opts.signal, maxRetries: 1 });
    let res: Response;
    try {
      res = await fetchToken(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: opts.clientId, client_secret: opts.clientSecret, redirect_uri: redirectUri }),
      });
    } catch (e) {
      throw new GoogleOAuthError(`Could not reach Google's token endpoint: ${redactor.message(e)}`);
    }
    const body = await tokenResponse(res, 'sign-in');
    const refreshToken = body.refresh_token;
    if (typeof refreshToken !== 'string' || !TOKEN.test(refreshToken)) {
      throw new GoogleOAuthError('Google did not return a refresh token: remove the app at https://myaccount.google.com/permissions and sign in again');
    }
    checkGrantedScopes(body.scope, opts.scopes, 'sign-in');
    return { refreshToken, scope: body.scope as string };
  } finally {
    clearTimeout(timer);
    if (onAbort) opts.signal?.removeEventListener('abort', onAbort);
    if (server) await closeServer(server);
  }
}

function closeServer(s: Server): Promise<void> {
  return new Promise<void>((r) => {
    s.close(() => r());
    s.closeAllConnections();
  });
}

// ---- access tokens for a sync ----

export interface TokenRequest {
  connector: string;
  scopes: readonly string[];
  /** Send client_secret too (Google's Desktop and Web clients need it; default true). */
  useClientSecret?: boolean;
}

type TokenCtx = Pick<SyncContext<unknown>, 'fetch' | 'secret' | 'signal'> & Partial<Pick<SyncContext<unknown>, 'secrets'>>;

interface Cached {
  token: string;
  expiresAt: number;
}

/**
 * The OAuth credential, read from ONE vault snapshot (`ctx.secrets`), so a relink running at the
 * same moment can never pair an old refresh token with a new client, or the other way round.
 */
async function credentialOf(ctx: TokenCtx, useClientSecret: boolean): Promise<{ clientId: string; refreshToken: string; clientSecret?: string }> {
  if (!ctx.secrets) {
    // Contexts without a snapshot reader (tests, embedders): one read at a time.
    return {
      clientId: await ctx.secret('client_id'),
      refreshToken: await ctx.secret('refresh_token'),
      clientSecret: useClientSecret ? await ctx.secret('client_secret') : undefined,
    };
  }
  const names = useClientSecret ? ['client_id', 'client_secret', 'refresh_token'] : ['client_id', 'refresh_token'];
  const got = await ctx.secrets(names);
  for (const n of names) if (typeof got[n] !== 'string') throw new GoogleOAuthError(`Secret ${n} is not set: run \`krnl-connectors oauth google\``);
  return { clientId: got.client_id!, refreshToken: got.refresh_token!, clientSecret: useClientSecret ? got.client_secret : undefined };
}

/** Resolves with `p`, or rejects as soon as `signal` aborts (the shared refresh itself keeps going). */
function raced<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new GoogleOAuthError('The token request was aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new GoogleOAuthError('The token request was aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export class GoogleTokenSource {
  private readonly cache = new Map<string, Cached>();
  private readonly inflight = new Map<string, Promise<Cached>>();
  private readonly now: () => number;
  /** Token endpoint calls made (tests and diagnostics). */
  refreshes = 0;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? (() => performance.now());
  }

  /** A valid access token for `req`, from the cache or a refresh. */
  async accessToken(ctx: TokenCtx, req: TokenRequest): Promise<string> {
    const { clientId, refreshToken, clientSecret } = await credentialOf(ctx, req.useClientSecret !== false);
    // The credential is part of the key (hashed), so a rotated refresh token never reuses an old access token.
    const cred = createHash('sha256').update(`${clientId}\0${refreshToken}\0${clientSecret ?? ''}`).digest('hex').slice(0, 32);
    const key = `${req.connector}\0${[...req.scopes].sort().join(' ')}\0${cred}`;
    for (let attempt = 0; ; attempt++) {
      const hit = this.cache.get(key);
      const t = this.now();
      if (hit && t < hit.expiresAt) return hit.token;
      if (hit) this.cache.delete(key);
      let p = this.inflight.get(key);
      if (!p) {
        p = this.refresh(ctx, { clientId, clientSecret, refreshToken }, req.scopes).then((c) => {
          this.cache.set(key, c);
          return c;
        });
        const mine = p;
        mine.finally(() => this.inflight.get(key) === mine && this.inflight.delete(key)).catch(() => {});
        this.inflight.set(key, p);
      }
      try {
        return (await raced(p, ctx.signal)).token;
      } catch (e) {
        // Another caller's refresh may have been aborted by that caller's run: try once on our own.
        if (attempt === 0 && !ctx.signal.aborted && e instanceof GoogleOAuthError && /aborted/.test(e.message) && this.inflight.get(key) !== p) continue;
        throw e;
      }
    }
  }

  /** Forgets cached tokens (after a 401 from an API, say), for one connector or all. */
  invalidate(connector?: string): void {
    for (const k of [...this.cache.keys()]) if (connector === undefined || k.startsWith(`${connector}\0`)) this.cache.delete(k);
  }

  private async refresh(ctx: TokenCtx, c: { clientId: string; clientSecret?: string; refreshToken: string }, scopes: readonly string[]): Promise<Cached> {
    this.refreshes++;
    let res: Response;
    try {
      res = await ctx.fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form({ grant_type: 'refresh_token', client_id: c.clientId, client_secret: c.clientSecret, refresh_token: c.refreshToken }),
      });
    } catch (e) {
      if (ctx.signal.aborted) throw new GoogleOAuthError('The token request was aborted');
      throw e;
    }
    const started = this.now();
    const body = await tokenResponse(res, 'token refresh');
    const token = body.access_token;
    if (typeof token !== 'string' || !TOKEN.test(token)) throw new GoogleOAuthError("Google's token endpoint returned no usable access token");
    // Every refresh: the token must carry this connector's scope and nothing broader.
    checkGrantedScopes(body.scope, scopes, 'token refresh');
    const expiresIn = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) && body.expires_in > 0 ? Math.min(body.expires_in, 86_400) : 3600;
    return { token, expiresAt: started + Math.max(0, expiresIn * 1000 - REFRESH_EARLY_MS) };
  }
}

/**
 * `GET`/`PUT`/`POST`/`DELETE` to a Google API with a bearer token. A 401 drops the cached token and
 * tries once more with a fresh one (a token revoked early, or a clock that lied).
 */
export async function googleFetch(
  ctx: TokenCtx,
  tokens: GoogleTokenSource,
  req: TokenRequest,
  url: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const token = await tokens.accessToken(ctx, req);
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: 'application/json' };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    const res = await ctx.fetch(url, { method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
    if (res.status === 401 && attempt === 0) {
      await discardBody(res);
      tokens.invalidate(req.connector);
      continue;
    }
    return res;
  }
}

/** A response body as JSON, parsed by hand: a SyntaxError would quote upstream's text. */
export async function jsonOf(res: Response, what: string): Promise<unknown> {
  try {
    return JSON.parse(await res.text());
  } catch {
    throw new Error(`${what} was not valid JSON`);
  }
}
