// KRNL OS signs people in to what changed? (KOB-8). It follows the OpenID Connect authorization code flow
// with PKCE, for one registered client. It is not a general provider: no registration, no consent screen,
// no key set.
//
//   GET  /api/auth/sso/authorize   the browser arrives from what changed? with a request
//   GET  /api/auth/sso/resume      the browser comes back from sign-in, to finish that request
//   POST /api/auth/sso/token       what changed?'s server trades a code for an ID token
//   POST /api/auth/sso/check       is this WorkOS session still live?
//   POST /api/auth/sso/revoke      end this WorkOS session
//
// Both servers hold one shared secret (WHAT_CHANGED_SECRET here). It authenticates the server calls, and signs
// the ID token (HS256), so whoever holds it can sign anyone in to what changed?. That is why a secret under 32
// bytes is not accepted at all, and why every route is a 404 until both variables are set.
//
// Nothing WorkOS says in its own words is passed on: the people and servers here are told only the OAuth
// error names below, and WorkOS's code goes to the server log (server/session.ts).
import { createHash, timingSafeEqual } from 'node:crypto';
import { SignJWT } from 'jose';
import { newSecret, sha256 } from '../convex/keys';
import { isHttpsOrigin } from '../convex/lib/whatChanged';
import { BASELINE_HEADERS } from '../shared/securityHeaders';
import { SSO_CLIENT_ID, SSO_RESUME_PATH, SSO_TOKEN_SECONDS } from '../shared/sso';
import {
  AuthError,
  COOKIE,
  SESSION_AGE,
  authenticate,
  config as workosConfig,
  cookie,
  hint,
  origin,
  readCookie,
  workos,
  workosGet,
  type Authenticated,
} from './session';

/** The request, kept while the person signs in. Path /api/auth, so it rides to the resume route and no further. */
const REQUEST_COOKIE = 'krnl_sso';
const REQUEST_AGE = 600;
const REQUEST_COOKIE_MAX = 1500;
const MAX_BODY = 8192;
/** WorkOS's sessions for one person, pages of 100, and no more pages than this. */
const MAX_PAGES = 10;

const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const CODE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
/** The state and nonce are what the other app made up: visible ASCII, no spaces, and short. */
const OPAQUE = /^[\x21-\x7e]{1,200}$/;
const WORKOS_ID = /^[A-Za-z0-9_-]{1,100}$/;
const SCOPES = new Set(['openid', 'profile', 'email']);

/* ---- what the database half does (convex/sso.ts) ---- */

export type IssuedCode = {
  codeHash: string;
  clientId: string;
  redirectUri: string;
  challenge: string;
  nonce: string;
  sub: string;
  email: string;
  name: string;
  emailVerified: boolean;
  sid: string;
};
export type ConsumedCode = Omit<IssuedCode, 'codeHash'> & { expiresAt: number };
export type SsoAction = 'authorize' | 'token' | 'check' | 'revoke';

export type SsoBackend = {
  /** Counts one request. `caller`: by network address, before the request is believed. `client`: by the client
   *  that has authenticated. Refused with how many milliseconds to wait. */
  limit(action: SsoAction, stage: 'caller' | 'client'): Promise<{ ok: true } | { ok: false; retryAfter: number }>;
  issue(code: IssuedCode): Promise<void>;
  /** Deletes the code's row and returns it, whatever state it is in. Null when there is none. */
  consume(codeHash: string): Promise<ConsumedCode | null>;
};

/** The backend over any way of running an internal mutation of convex/sso.ts: the hub's handler, or a test. */
export function ssoBackend(
  run: (fn: 'limit' | 'issue' | 'consume', args: Record<string, unknown>) => Promise<unknown>,
): SsoBackend {
  return {
    limit: (action, stage) => run('limit', { action, stage }) as ReturnType<SsoBackend['limit']>,
    issue: async (code) => void (await run('issue', code)),
    consume: (codeHash) => run('consume', { codeHash }) as Promise<ConsumedCode | null>,
  };
}

/* ---- configuration ---- */

type Config = { redirectUri: string; secrets: string[] };

const warned = new Set<string>();
function warnOnce(message: string) {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`[sso] ${message}`);
}

/** The other app's address and the shared secrets, or null: with either unset there is no hand-off, and a
 *  value that cannot be used is the same as none, because a half-working sign-in is worse than a closed one.
 *  The warning names the variable and never its value. */
function ssoConfig(): Config | null {
  const base = process.env.WHAT_CHANGED_ORIGIN?.trim();
  const secrets = (process.env.WHAT_CHANGED_SECRET ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!base || !secrets.length) return null;
  if (!isHttpsOrigin(base)) {
    warnOnce(
      'WHAT_CHANGED_ORIGIN is not an https origin such as https://changes.krnl.studio, so sign-in to what changed? is off.',
    );
    return null;
  }
  if (secrets.some((s) => Buffer.byteLength(s) < 32)) {
    warnOnce('A secret in WHAT_CHANGED_SECRET is shorter than 32 bytes, so sign-in to what changed? is off.');
    return null;
  }
  return { redirectUri: `${base}/api/auth/krnl/callback`, secrets };
}

/* ---- responses ---- */

/** On every response of the hand-off: a code in an address must not leak in a Referer, or sit in a cache. */
const HAND_OFF = { 'referrer-policy': 'no-referrer', 'cache-control': 'no-store', ...BASELINE_HEADERS };

function respond(
  body: ConstructorParameters<typeof Response>[0],
  status: number,
  headers: Record<string, string> = {},
  cookies: string[] = [],
) {
  const all = new Headers({ ...headers, ...HAND_OFF });
  for (const c of cookies) all.append('set-cookie', c);
  return new Response(body, { status, headers: all });
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  respond(JSON.stringify(body), status, { 'content-type': 'application/json', ...headers });
const notFound = () => json({ error: 'Not found' }, 404);
const oauthError = (error: string, status = 400, headers: Record<string, string> = {}) =>
  json({ error }, status, headers);
const tooMany = (retryAfter: number) =>
  oauthError('temporarily_unavailable', 429, { 'retry-after': String(Math.max(1, Math.ceil(retryAfter / 1000))) });

const STYLE =
  ':root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif}' +
  'main{max-width:26rem;padding:1.5rem}h1{font-size:1.4rem;line-height:1.2;margin:0 0 .75rem}p{margin:0 0 1rem}a{color:inherit}';
/** The page's one style block is allowed by its hash, so the page can promise to run nothing else. */
const POLICY = [
  "default-src 'none'",
  `style-src 'sha256-${createHash('sha256').update(STYLE).digest('base64')}'`,
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** A page for a person who arrived from a link that cannot be followed. Fixed words: nothing the request
 *  said is ever put on it. */
function errorPage(
  status: number,
  heading: string,
  message: string,
  headers: Record<string, string> = {},
  cookies: string[] = [],
) {
  const html =
    `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>${heading} - KRNL OS</title><style>${STYLE}</style></head>` +
    `<body><main><h1>${heading}</h1><p>${message}</p><p><a href="/">Go to KRNL OS</a></p></main></body></html>`;
  return respond(
    html,
    status,
    {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': POLICY,
      'x-frame-options': 'DENY',
      ...headers,
    },
    cookies,
  );
}
const badLink = () =>
  errorPage(
    400,
    'This sign-in link is not valid',
    'KRNL OS could not tell which app asked you to sign in, or where to send you afterwards, so it has stopped. Go back to the app and try again.',
  );
const expiredLink = (cookies: string[]) =>
  errorPage(
    400,
    'This sign-in link has expired',
    'Go back to the app you were signing in to and start again.',
    {},
    cookies,
  );
const unavailablePage = () => errorPage(502, 'Sign-in is unavailable right now', 'Try again in a minute.');
const tooManyPage = (retryAfter: number) =>
  errorPage(429, 'Too many attempts', 'Wait a minute, then go back to the app and try again.', {
    'retry-after': String(Math.max(1, Math.ceil(retryAfter / 1000))),
  });

function redirect(to: string, cookies: string[] = []) {
  return respond(null, 302, { location: to }, cookies);
}

/* ---- the request from what changed? ---- */

type Ask = { challenge: string; state: string; nonce: string };
type Verdict =
  | { ok: true; ask: Ask; none: boolean }
  | { ok: false; error: 'invalid_request' | 'invalid_scope'; state: string | null };

/** The value of a parameter given exactly once. A parameter given twice has no one value. */
const once = (params: URLSearchParams, name: string) => {
  const all = params.getAll(name);
  return all.length === 1 ? all[0] : null;
};

/** The client and the redirect address come first and exactly as configured, because they decide whether
 *  the browser may be sent anywhere at all. */
function knownClient(params: URLSearchParams, cfg: Config) {
  const ids = params.getAll('client_id');
  const uris = params.getAll('redirect_uri');
  return ids.length === 1 && ids[0] === SSO_CLIENT_ID && uris.length === 1 && uris[0] === cfg.redirectUri;
}

function check(params: URLSearchParams): Verdict {
  const given = once(params, 'state');
  // The state goes back only when it is one good value.
  const state = given !== null && OPAQUE.test(given) ? given : null;
  const refuse = (error: 'invalid_request' | 'invalid_scope') => ({ ok: false as const, error, state });
  const challenge = once(params, 'code_challenge');
  const nonce = once(params, 'nonce');
  const scope = once(params, 'scope');
  const prompts = params.getAll('prompt');
  if (
    once(params, 'response_type') !== 'code' ||
    // Only S256: a request that does not say so would mean plain, which proves nothing.
    once(params, 'code_challenge_method') !== 'S256' ||
    !challenge ||
    !CHALLENGE.test(challenge) ||
    state === null ||
    !nonce ||
    !OPAQUE.test(nonce) ||
    scope === null ||
    // `none` is the only prompt there is. The others ask to sign in again or consent, which cannot be done.
    prompts.length > 1 ||
    (prompts.length === 1 && prompts[0] !== 'none')
  )
    return refuse('invalid_request');
  const asked = scope.split(' ');
  if (!asked.includes('openid') || asked.some((s) => !SCOPES.has(s))) return refuse('invalid_scope');
  return { ok: true, ask: { challenge, state, nonce }, none: prompts.length === 1 };
}

const encodeAsk = (ask: Ask) =>
  Buffer.from(JSON.stringify({ c: ask.challenge, s: ask.state, n: ask.nonce })).toString('base64url');

/** The request kept in the cookie, checked as strictly as when it first arrived. */
function decodeAsk(raw: string): Ask | null {
  if (raw.length > REQUEST_COOKIE_MAX) return null;
  try {
    const kept = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>;
    const { c, s, n } = kept ?? {};
    if (typeof c !== 'string' || typeof s !== 'string' || typeof n !== 'string') return null;
    return CHALLENGE.test(c) && OPAQUE.test(s) && OPAQUE.test(n) ? { challenge: c, state: s, nonce: n } : null;
  } catch {
    return null;
  }
}

/** Back to what changed?, with a code or an error. */
function sendBack(cfg: Config, params: Record<string, string | null>, cookies: string[] = []) {
  const to = new URL(cfg.redirectUri);
  for (const [name, value] of Object.entries(params)) if (value !== null) to.searchParams.set(name, value);
  return redirect(to.toString(), cookies);
}

/** A refusal WorkOS gave to the refresh token itself, as opposed to one that says nothing about this
 *  person's session (our own key refused, a rate limit, an outage). */
const sessionEnded = (e: unknown) =>
  e instanceof AuthError && e.status === 400 && ![401, 403, 429].includes(e.upstream);

/** Steps 3 and 4 of the hand-off, for a request that is already known to be well formed: who is signed in,
 *  and a code if they are. `resumed`: this is the return from sign-in, so being signed out still is the end. */
async function proceed(
  req: Request,
  cfg: Config,
  backend: SsoBackend,
  ask: Ask,
  none: boolean,
  resumed: boolean,
  kept: string[],
) {
  // The cookies to set on whatever answer this is. They grow once the session has been refreshed.
  let jar = kept;
  const back = (error: string) => sendBack(cfg, { error, state: ask.state }, jar);
  const wos = workosConfig();
  if (!wos) {
    warnOnce(
      'Sign-in is not set up on this server (WORKOS_API_KEY or WORKOS_CLIENT_ID), so the hand-off to what changed? cannot work.',
    );
    return back('server_error');
  }
  const refreshToken = readCookie(req, COOKIE);
  let who: Authenticated | null = null;
  if (refreshToken) {
    try {
      who = await authenticate(wos, req, { grant_type: 'refresh_token', refresh_token: refreshToken });
    } catch (e) {
      // A refused refresh token is a session that ended. Its cookie is left as it is: another tab may have
      // just rotated the token, and clearing the cookie here could undo the new one.
      if (!sessionEnded(e)) {
        if (!(e instanceof AuthError)) console.error('[sso]', e);
        return back('temporarily_unavailable');
      }
    }
  }
  if (!who) {
    if (none || resumed) return back('login_required');
    return redirect(`/signin?return=${encodeURIComponent(SSO_RESUME_PATH)}`, [
      ...jar,
      cookie(REQUEST_COOKIE, encodeAsk(ask), REQUEST_AGE),
    ]);
  }
  // WorkOS has used up the old refresh token, so the new one must reach the browser whatever happens next.
  jar = [...jar, cookie(COOKIE, who.refreshToken, SESSION_AGE), hint(true)];
  if (!who.emailVerified) return back('access_denied');
  if (!who.user.id || !who.user.email || !who.sid) {
    console.error('[sso] WorkOS signed in a session with no user, email or session id');
    return back('server_error');
  }
  const code = newSecret('');
  try {
    await backend.issue({
      codeHash: await sha256(code),
      clientId: SSO_CLIENT_ID,
      redirectUri: cfg.redirectUri,
      challenge: ask.challenge,
      nonce: ask.nonce,
      sub: who.user.id,
      email: who.user.email,
      name: [who.user.firstName, who.user.lastName].filter(Boolean).join(' '),
      emailVerified: true,
      sid: who.sid,
    });
  } catch (e) {
    console.error('[sso]', e);
    return back('server_error');
  }
  return sendBack(cfg, { code, state: ask.state }, jar);
}

async function authorize(req: Request, cfg: Config, backend: SsoBackend) {
  const limited = await backend.limit('authorize', 'caller');
  if (!limited.ok) return tooManyPage(limited.retryAfter);
  const params = new URL(req.url).searchParams;
  if (!knownClient(params, cfg)) return badLink();
  const verdict = check(params);
  if (!verdict.ok) return sendBack(cfg, { error: verdict.error, state: verdict.state });
  return proceed(req, cfg, backend, verdict.ask, verdict.none, false, []);
}

async function resume(req: Request, cfg: Config, backend: SsoBackend) {
  const limited = await backend.limit('authorize', 'caller');
  if (!limited.ok) return tooManyPage(limited.retryAfter);
  // The request is used once: the cookie goes whatever happens.
  const clear = cookie(REQUEST_COOKIE, '', 0);
  const raw = readCookie(req, REQUEST_COOKIE);
  const ask = raw ? decodeAsk(raw) : null;
  if (!ask) return expiredLink([clear]);
  return proceed(req, cfg, backend, ask, false, true, [clear]);
}

/* ---- the calls from what changed?'s server ---- */

/** The same, whether or not the given value matches, and whatever the lengths: both are hashed first. */
function sameSecret(given: string, wanted: string) {
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(wanted).digest();
  return timingSafeEqual(a, b);
}

/** HTTP Basic, `what-changed:<secret>`, with the secret as written. Every accepted secret is compared, and the
 *  client id too, before the answer is known, so the time taken says nothing about which part was wrong. */
function authenticated(req: Request, cfg: Config) {
  const header = /^Basic\s+([A-Za-z0-9+/=_-]+)$/i.exec(req.headers.get('authorization') ?? '')?.[1] ?? '';
  const decoded = Buffer.from(header, 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  const id = colon < 0 ? '' : decoded.slice(0, colon);
  const secret = colon < 0 ? '' : decoded.slice(colon + 1);
  const idOk = sameSecret(id, SSO_CLIENT_ID);
  let secretOk = false;
  for (const wanted of cfg.secrets) secretOk = sameSecret(secret, wanted) || secretOk;
  return idOk && secretOk && colon >= 0;
}

/** The limits and the client's secret, in that order: the address is counted before anything is believed, and
 *  the client's own allowance only once it has shown its secret. Null when the call may go on. */
async function guard(req: Request, cfg: Config, backend: SsoBackend, action: Exclude<SsoAction, 'authorize'>) {
  const caller = await backend.limit(action, 'caller');
  if (!caller.ok) return tooMany(caller.retryAfter);
  if (!authenticated(req, cfg))
    return oauthError('invalid_client', 401, { 'www-authenticate': 'Basic realm="KRNL OS", charset="UTF-8"' });
  const client = await backend.limit(action, 'client');
  if (!client.ok) return tooMany(client.retryAfter);
  return null;
}

/** The fields of a form or JSON body, all strings, none given twice, in a short body. Null for anything else. */
async function fields(req: Request): Promise<Record<string, string> | null> {
  const type = (req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded' && type !== 'application/json') return null;
  const length = Number(req.headers.get('content-length'));
  if (Number.isFinite(length) && length > MAX_BODY) return null;
  const body = await readCapped(req);
  if (body === null) return null;
  const out: Record<string, string> = {};
  if (type === 'application/json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    for (const [name, value] of Object.entries(parsed)) {
      if (typeof value !== 'string') return null;
      out[name] = value;
    }
    return out;
  }
  const form = new URLSearchParams(body);
  for (const name of new Set(form.keys())) {
    const all = form.getAll(name);
    if (all.length !== 1) return null;
    out[name] = all[0];
  }
  return out;
}

async function readCapped(req: Request) {
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

async function token(req: Request, cfg: Config, backend: SsoBackend) {
  const stopped = await guard(req, cfg, backend, 'token');
  if (stopped) return stopped;
  const given = await fields(req);
  if (!given) return oauthError('invalid_request');
  const { grant_type, code, redirect_uri, code_verifier, client_id } = given;
  if (grant_type !== 'authorization_code' || !code || !redirect_uri || !code_verifier)
    return oauthError('invalid_request');
  // A client_id in the body, which Basic makes unnecessary, must be the client that authenticated.
  if (client_id !== undefined && client_id !== SSO_CLIENT_ID) return oauthError('invalid_request');

  // The code is used up first, so whatever is wrong with the rest, no second try can succeed with it.
  const row = CODE.test(code) ? await backend.consume(await sha256(code)) : null;
  if (
    !row ||
    row.expiresAt <= Date.now() ||
    row.clientId !== SSO_CLIENT_ID ||
    row.redirectUri !== redirect_uri ||
    !row.emailVerified ||
    !VERIFIER.test(code_verifier) ||
    !sameSecret(challengeOf(code_verifier), row.challenge)
  )
    return oauthError('invalid_grant');

  const issued = Math.floor(Date.now() / 1000);
  const idToken = await new SignJWT({
    nonce: row.nonce,
    email: row.email,
    email_verified: row.emailVerified,
    name: row.name,
    sid: row.sid,
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(origin(req))
    .setAudience(SSO_CLIENT_ID)
    .setSubject(row.sub)
    .setIssuedAt(issued)
    .setExpirationTime(issued + SSO_TOKEN_SECONDS)
    // Always the first secret: a rotation changes what is accepted, and signs with the new one from the start.
    .sign(new TextEncoder().encode(cfg.secrets[0]));
  return json({ token_type: 'Bearer', expires_in: SSO_TOKEN_SECONDS, id_token: idToken }, 200, { pragma: 'no-cache' });
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Whether WorkOS lists this session as live for this person. Throws when WorkOS cannot be asked. A session not
 *  found within MAX_PAGES pages of 100 is counted as not live, as the contract says (it is the stricter answer). */
async function live(wos: NonNullable<ReturnType<typeof workosConfig>>, sub: string, sid: string) {
  let after = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await workosGet(
      wos,
      `/user_management/users/${encodeURIComponent(sub)}/sessions?limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`,
    );
    if (!Array.isArray(data.data)) throw new Error('WorkOS answered without a list of sessions');
    for (const s of data.data)
      if (record(s) && s.id === sid) return s.status === 'active' && (s.ended_at === null || s.ended_at === undefined);
    const next = record(data.list_metadata) ? data.list_metadata.after : null;
    if (typeof next !== 'string' || !next) return false;
    after = next;
  }
  return false;
}

/** WorkOS could not be asked, or did not make sense: 502, and never an answer about the session. */
const unreachable = (e: unknown) => {
  if (!(e instanceof AuthError)) console.error('[sso]', e);
  return oauthError('temporarily_unavailable', 502);
};

async function checkSession(req: Request, cfg: Config, backend: SsoBackend) {
  const stopped = await guard(req, cfg, backend, 'check');
  if (stopped) return stopped;
  const given = await fields(req);
  if (!given || !WORKOS_ID.test(given.sub ?? '') || !WORKOS_ID.test(given.sid ?? ''))
    return oauthError('invalid_request');
  const wos = workosConfig();
  if (!wos) return unreachable(new Error('WORKOS_API_KEY or WORKOS_CLIENT_ID is not set'));
  try {
    return json({ active: await live(wos, given.sub, given.sid) });
  } catch (e) {
    // WorkOS knowing no such person is an answer: they have no live session. Anything else is not.
    if (e instanceof AuthError && e.upstream === 404) return json({ active: false });
    return unreachable(e);
  }
}

async function revoke(req: Request, cfg: Config, backend: SsoBackend) {
  const stopped = await guard(req, cfg, backend, 'revoke');
  if (stopped) return stopped;
  const given = await fields(req);
  if (!given || !WORKOS_ID.test(given.sid ?? '')) return oauthError('invalid_request');
  const wos = workosConfig();
  if (!wos) return unreachable(new Error('WORKOS_API_KEY or WORKOS_CLIENT_ID is not set'));
  try {
    await workos(wos, '/user_management/sessions/revoke', { session_id: given.sid });
  } catch (e) {
    // A session WorkOS does not know is as ended as it can be.
    if (!(e instanceof AuthError && e.upstream === 404)) return unreachable(e);
  }
  return json({ ok: true });
}

/* ---- routing ---- */

const ROUTES = new Map<
  string,
  { method: 'GET' | 'POST'; run: (req: Request, cfg: Config, backend: SsoBackend) => Promise<Response> }
>([
  ['authorize', { method: 'GET', run: authorize }],
  ['resume', { method: 'GET', run: resume }],
  ['token', { method: 'POST', run: token }],
  ['check', { method: 'POST', run: checkSession }],
  ['revoke', { method: 'POST', run: revoke }],
]);

/** Answers /api/auth/sso/* and returns null for any other path. */
export async function handleSso(req: Request, backend: SsoBackend): Promise<Response | null> {
  const path = new URL(req.url).pathname.replace(/\/+$/, '');
  if (path !== '/api/auth/sso' && !path.startsWith('/api/auth/sso/')) return null;
  // Not set up: nothing here exists, and the answer is the one for any path that does not.
  const cfg = ssoConfig();
  const route = cfg ? ROUTES.get(path.slice('/api/auth/sso/'.length)) : undefined;
  if (!cfg || !route) return notFound();
  if (req.method !== route.method) return json({ error: 'invalid_request' }, 405, { allow: route.method });
  try {
    return await route.run(req, cfg, backend);
  } catch (e) {
    console.error('[sso]', e);
    return route.method === 'GET' ? unavailablePage() : oauthError('temporarily_unavailable', 502);
  }
}
