// Sign-in on our own domain: /api/auth/*.
//
// WorkOS still owns the users and issues the tokens, but people never see a WorkOS page: the app
// asks for an email code or sends them straight to Google or GitHub, and the server talks to
// WorkOS with the API key. The refresh token lives in an HttpOnly cookie on this origin; the
// browser keeps only the short-lived access token, in memory.
//
//   POST /api/auth/email     { email }          sends a sign-in code (limited: SignInGate)
//   POST /api/auth/verify    { email, code }    signs in with that code (limited: SignInGate)
//   GET  /api/auth/start?provider=google|github&return=/path
//   GET  /api/auth/callback                     where Google or GitHub (through WorkOS) come back
//   POST /api/auth/token                        a fresh access token from the cookie
//   POST /api/auth/adopt     { refreshToken }   moves a session the old AuthKit client kept in
//                                               localStorage into the cookie, once
//   POST /api/auth/signout
//
// /api/auth/sso/* is the other direction, KRNL OS signing people in to what changed? and what's true? (server/sso.ts). It
// reuses the helpers exported below.
import { createHash, randomBytes } from 'node:crypto';
import { decodeJwt } from 'jose';
import { signedSessionId } from './auth';
import { githubSessionCookie, type SetupSession } from '../convex/lib/github';
import { SSO_RESUME_PATH } from '../shared/sso';

const API = 'https://api.workos.com';
export const COOKIE = 'krnl_session';
const STATE_COOKIE = 'krnl_oauth';
/** A readable "signed in" hint for the whole site, with nothing secret in it. "/" checks it before
 *  any code loads, to boot the app rather than show the landing page (src/lib/session.ts). */
const HINT_COOKIE = 'krnl_signed_in';
/** WorkOS ends idle sessions itself; the cookie only needs to outlive them. */
export const SESSION_AGE = 60 * 60 * 24 * 30;
const PROVIDERS: Record<string, string> = { google: 'GoogleOAuth', github: 'GitHubOAuth' };

export type SessionUser = {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  profilePictureUrl: string | null;
};
export type Authenticated = {
  user: SessionUser;
  accessToken: string;
  refreshToken: string;
  /** Whether WorkOS has verified the user's email. Never sent to the browser: SessionUser is. */
  emailVerified: boolean;
  /** The WorkOS session, from the access token. It stays the same across refreshes. */
  sid: string | null;
};
export type Config = { apiKey: string; clientId: string };

/** Counts one code request or attempt against the limits (convex/signInLimits.ts), for this client and
 *  this address. `emailHash` is `emailKey(email)`. Refused with how long to wait, in milliseconds, and
 *  whether it was the address or the client that ran out. */
export type SignInGate = (
  action: 'send' | 'verify',
  emailHash: string,
) => Promise<{ ok: true } | { ok: false; retryAfter: number; scope: 'address' | 'client' }>;

/** Thrown for a request WorkOS refused, with words a person can act on. `status` is ours to answer with;
 *  `upstream` is what WorkOS said (0 when it could not be reached), for the callers that must tell
 *  "no such thing" from "could not ask". */
export class AuthError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly upstream = 0,
  ) {
    super(message);
  }
}

export function config(): Config | null {
  const apiKey = process.env.WORKOS_API_KEY;
  // WORKOS_CLIENT_ID may list several clients for token checks (server/auth.ts); sign-in uses the first.
  const clientId = (process.env.WORKOS_CLIENT_ID ?? '').split(',')[0]?.trim();
  return apiKey && clientId ? { apiKey, clientId } : null;
}

const json = (body: unknown, status = 200, headers: Headers = new Headers()) => {
  headers.set('content-type', 'application/json');
  headers.set('cache-control', 'no-store');
  return new Response(JSON.stringify(body), { status, headers });
};

export function cookie(name: string, value: string, maxAge: number) {
  return `${name}=${value}; Path=/api/auth; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export function hint(on: boolean) {
  return `${HINT_COOKIE}=${on ? '1' : ''}; Path=/; Max-Age=${on ? SESSION_AGE : 0}; Secure; SameSite=Lax`;
}

export function readCookie(req: Request, name: string) {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

/** This deployment's public address: the configured one, or the address the request came to. */
export function origin(req: Request) {
  return configuredOrigin() ?? new URL(req.url).origin;
}

/** The configured public address alone, for code that has no request to read one from (a Convex action). It
 *  is the value `origin` gives whenever it is set, so what is signed as the issuer is the same in both. */
export function configuredOrigin() {
  const set = process.env.ATLAS_PUBLIC_URL;
  return set === undefined ? null : set.replace(/\/+$/, '');
}

/** Writes must come from our own pages: a JSON body and our Origin, which a form on another site cannot send. */
function sameOrigin(req: Request) {
  const from = req.headers.get('origin');
  const ours = new Set([origin(req), new URL(req.url).origin]);
  return !!from && ours.has(from) && (req.headers.get('content-type') ?? '').includes('application/json');
}

/** The base a return path is read against, as a browser will read it. It is never shown or opened. */
const RETURN_BASE = 'https://return.krnl.invalid';

/** Only a path on this site, so the return address can never send someone elsewhere. Nothing under /api/ is
 *  allowed but the one address that finishes a hand-off to what changed? or what's true?, spelt exactly. */
export function safeReturn(raw: string | null) {
  if (raw === SSO_RESUME_PATH) return raw;
  // A browser reads a backslash as a slash and drops tabs and line breaks from a Location, so `/\evil.example` and
  // `/<tab>/evil.example` both lead to another site. Only printable ASCII is kept: that refuses every space and control
  // character, and anything a Location header cannot carry (it would throw after the session cookie was set).
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || /[^\x21-\x7e]|\\/.test(raw)) return '/';
  const kept = raw.slice(0, 2000);
  let url: URL;
  try {
    url = new URL(kept, RETURN_BASE);
  } catch {
    return '/';
  }
  // Read the way a browser reads it: `/w/../api/auth/signout` is under /api/ too, and dot segments go, so
  // `/.//evil.example` comes out as `//evil.example`, another site.
  const path = url.pathname;
  if (url.origin !== RETURN_BASE || path.toLowerCase().startsWith('/api/') || path.startsWith('//')) return '/';
  return kept;
}

/** A string field of a JSON body, or empty. */
const text = (v: unknown) => (typeof v === 'string' ? v : '');

function userOf(u: Record<string, unknown>): SessionUser {
  const s = (k: string) => text(u[k]) || null;
  return {
    id: text(u.id),
    email: text(u.email),
    firstName: s('first_name'),
    lastName: s('last_name'),
    profilePictureUrl: s('profile_picture_url'),
  };
}

const WRONG_CODE = 'That code did not work. Check it, or send a new one.';
const FAILED = 'Sign-in failed. Try again.';
const WORKOS_TIMEOUT_MS = 15_000;

/** Plain words for the refusals a person can act on, or null for any other. */
function refusal(code: string | undefined) {
  if (code === 'invalid_grant' || code === 'magic_auth_code_expired' || code === 'invalid_one_time_code')
    return WRONG_CODE;
  if (code === 'email_verification_required')
    return 'Check your email for a code to confirm your address, then sign in again.';
  if (code === 'organization_selection_required')
    return 'Your account belongs to several organisations. Sign in with Google or GitHub instead.';
  return null;
}

/** Calls WorkOS. Only sentences written in this file ever reach the client: WorkOS's own message can name the
 *  address or say whether it has an account. A refusal that has no sentence of its own says `otherwise`,
 *  and its code goes to the server log. */
async function call(
  cfg: Config,
  method: 'GET' | 'POST',
  path: string,
  body: Record<string, unknown> | undefined,
  otherwise: string,
) {
  // Given up after 15 seconds, body and all, so a slow WorkOS cannot hold a sign-in or a change to a project's
  // products (whatChanged.ts) for longer than it has.
  const signal = AbortSignal.timeout(WORKOS_TIMEOUT_MS);
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'authorization': `Bearer ${cfg.apiKey}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal,
  });
  const data = (await res.json().catch((e: unknown) => {
    if (signal.aborted) throw e;
    return {};
  })) as Record<string, unknown>;
  if (!res.ok) {
    const code = text(data.code ?? data.error).slice(0, 80) || undefined;
    const known = refusal(code);
    // The route, without the query or the id of whoever it was about.
    if (!known)
      console.warn('[auth] WorkOS refused a request', {
        path: path.split('?')[0].replace(/\/users\/[^/]+/, '/users/{id}'),
        status: res.status,
        code,
      });
    throw new AuthError(known ?? (res.status >= 500 ? FAILED : otherwise), res.status >= 500 ? 502 : 400, res.status);
  }
  return data;
}

export const workos = (cfg: Config, path: string, body: Record<string, unknown>, otherwise = FAILED) =>
  call(cfg, 'POST', path, body, otherwise);

/** A read from WorkOS, with the same rules about what is said to whom. */
export const workosGet = (cfg: Config, path: string) => call(cfg, 'GET', path, undefined, FAILED);

/** WorkOS can end a browser's sign-in while it is away on GitHub. */
export async function githubSessionActive(session: SetupSession) {
  const cfg = config();
  if (!cfg) return false;
  try {
    const base = `/user_management/users/${encodeURIComponent(session.user)}/sessions`;
    let after = '';
    do {
      const path = `${base}?limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`;
      const page = await workosGet(cfg, path);
      if (Array.isArray(page.data) && page.data.some((row) => row?.id === session.sid && row.status === 'active')) return true;
      const next = (page.list_metadata as { after?: unknown } | undefined)?.after;
      after = typeof next === 'string' && next !== after ? next : '';
    } while (after);
  } catch {
    return false;
  }
  return false;
}

export async function authenticate(
  cfg: Config,
  req: Request,
  grant: Record<string, unknown>,
  otherwise?: string,
): Promise<Authenticated> {
  const data = await workos(
    cfg,
    '/user_management/authenticate',
    {
      client_id: cfg.clientId,
      client_secret: cfg.apiKey,
      ip_address: req.headers.get('x-real-ip') ?? req.headers.get('x-forwarded-for')?.split(',')[0]?.trim(),
      user_agent: req.headers.get('user-agent') ?? undefined,
      ...grant,
    },
    otherwise,
  );
  if (typeof data.access_token !== 'string' || typeof data.refresh_token !== 'string' || !data.user)
    throw new AuthError(FAILED, 502);
  return {
    user: userOf(data.user as Record<string, unknown>),
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    emailVerified: (data.user as Record<string, unknown>).email_verified === true,
    sid: sessionOf(data.access_token),
  };
}

/** The WorkOS session an access token belongs to. The token came from WorkOS itself, in answer to our own
 *  request, so it is read here and not verified again. */
function sessionOf(accessToken: string) {
  try {
    const { sid } = decodeJwt(accessToken);
    return typeof sid === 'string' && sid ? sid : null;
  } catch {
    return null;
  }
}

function setGithubSession(headers: Headers, a?: Authenticated) {
  if (process.env.GITHUB_WEBHOOK_SECRET)
    headers.append('set-cookie', githubSessionCookie(a?.sid ? { user: a.user.id, sid: a.sid } : null, SESSION_AGE));
}

function signedIn(a: Authenticated) {
  const headers = new Headers();
  headers.append('set-cookie', cookie(COOKIE, a.refreshToken, SESSION_AGE));
  headers.append('set-cookie', hint(true));
  setGithubSession(headers, a);
  return json({ user: a.user, accessToken: a.accessToken }, 200, headers);
}

function signedOut(status = 200) {
  const headers = new Headers();
  headers.append('set-cookie', cookie(COOKIE, '', 0));
  headers.append('set-cookie', hint(false));
  setGithubSession(headers);
  return json({ user: null }, status, headers);
}

async function body(req: Request): Promise<Record<string, unknown>> {
  try {
    const b = await req.json();
    return b && typeof b === 'object' ? (b as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

/** What the limits know of an address: a hash, so the address itself goes no further. `me+anything@` is
 *  counted as `me@`, since both reach one inbox and a tag would otherwise give every try a fresh allowance. */
export const emailKey = (email: string) =>
  createHash('sha256').update(`atlas-signin-email:${email.replace(/\+[^@]*@/, '@')}`).digest('hex');

/** "12 minutes", "1 hour": how long until a refused person may try again, rounded up. */
export function waitText(ms: number) {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  if (seconds < 60) return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  const hours = Math.ceil(minutes / 60);
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
}

const REFUSED = {
  send: {
    address: (wait: string) => `Too many codes have been requested for this address. Try again in ${wait}.`,
    client: (wait: string) => `Too many codes have been requested from this network. Try again in ${wait}.`,
  },
  verify: {
    address: (wait: string) => `Too many wrong codes. Send a new code, or try again in ${wait}.`,
    client: (wait: string) => `Too many attempts from this network. Try again in ${wait}.`,
  },
};

/** Charges the limits, and answers 429 when they refuse. The same words for every address, whether or
 *  not it has an account: the count is taken before WorkOS is asked anything. */
async function limited(gate: SignInGate, action: 'send' | 'verify', email: string) {
  const turn = await gate(action, emailKey(email));
  if (turn.ok) return null;
  const retryAfter = String(Math.max(1, Math.ceil(turn.retryAfter / 1000)));
  return json({ error: REFUSED[action][turn.scope](waitText(turn.retryAfter)) }, 429, new Headers({ 'retry-after': retryAfter }));
}

/** Told of each new sign-in session (not a refresh), so deleting can ask for a recent one (convex/lib/signIns.ts). */
export type SessionStarted = (sid: string) => Promise<void>;

/** A new session is noted, and a failure to note it never stops the sign-in: deleting then asks again. */
async function noteStarted(started: SessionStarted | undefined, a: Authenticated) {
  if (!started || !a.sid) return;
  try {
    await started(a.sid);
  } catch (e) {
    console.error('[auth] could not note the sign-in', e);
  }
}

/** Answers /api/auth/* and returns null for any other path. */
export async function handleSession(req: Request, gate: SignInGate, started?: SessionStarted): Promise<Response | null> {
  const path = new URL(req.url).pathname.replace(/\/+$/, '');
  if (!path.startsWith('/api/auth/')) return null;
  const route = path.slice('/api/auth/'.length);
  const cfg = config();
  if (!cfg) return json({ error: 'Sign-in is not set up on this server.' }, 503);
  try {
    if (req.method === 'GET' && route === 'start') return start(cfg, req);
    if (req.method === 'GET' && route === 'callback') return await callback(cfg, req, started);
    if (req.method !== 'POST') return json({ error: 'Not found' }, 404);
    if (!sameOrigin(req)) return json({ error: 'Not allowed' }, 403);

    if (route === 'email') {
      const email = text((await body(req)).email)
        .trim()
        .toLowerCase();
      if (!EMAIL.test(email)) return json({ error: 'Enter a valid email address.' }, 400);
      const refused = await limited(gate, 'send', email);
      if (refused) return refused;
      await workos(cfg, '/user_management/magic_auth', { email });
      return json({ ok: true });
    }
    if (route === 'verify') {
      const b = await body(req);
      const email = text(b.email).trim().toLowerCase();
      const code = text(b.code).replace(/\s/g, '');
      if (!EMAIL.test(email) || !/^\d{6}$/.test(code))
        return json({ error: 'Enter the 6-digit code from the email.' }, 400);
      const refused = await limited(gate, 'verify', email);
      if (refused) return refused;
      // WorkOS answers a wrong code and an address it has no account for in different words. Both are
      // "that code did not work" here, so the answer never says which addresses have an account.
      const a = await authenticate(
        cfg,
        req,
        { grant_type: 'urn:workos:oauth:grant-type:magic-auth:code', email, code },
        WRONG_CODE,
      );
      await noteStarted(started, a);
      return signedIn(a);
    }
    if (route === 'token') {
      const refreshToken = readCookie(req, COOKIE);
      if (!refreshToken) return signedOut();
      try {
        return signedIn(await authenticate(cfg, req, { grant_type: 'refresh_token', refresh_token: refreshToken }));
      } catch (e) {
        // A refused refresh token is a session that ended: sign out. WorkOS being down is not.
        if (e instanceof AuthError && e.status === 400) return signedOut();
        throw e;
      }
    }
    if (route === 'adopt') {
      const refreshToken = text((await body(req)).refreshToken);
      if (!refreshToken || refreshToken.length > 4000) return json({ error: 'No session to move.' }, 400);
      try {
        return signedIn(await authenticate(cfg, req, { grant_type: 'refresh_token', refresh_token: refreshToken }));
      } catch (e) {
        if (e instanceof AuthError && e.status === 400) return signedOut();
        throw e;
      }
    }
    if (route === 'signout') {
      const token = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
      try {
        // Only a session named in a token WorkOS signed is ended. Anything else only clears the cookie.
        const sid = token ? await signedSessionId(token) : null;
        if (sid) await workos(cfg, '/user_management/sessions/revoke', { session_id: sid });
      } catch {
        /* The cookie goes either way; the session also ends when its refresh token is never used again. */
      }
      return signedOut();
    }
    return json({ error: 'Not found' }, 404);
  } catch (e) {
    if (e instanceof AuthError) return json({ error: e.message }, e.status);
    console.error('[auth]', e);
    return json({ error: 'Sign-in is unavailable right now. Try again in a minute.' }, 502);
  }
}

/** Sends the browser straight to Google or GitHub, by way of WorkOS, with a one-time state. */
function start(cfg: Config, req: Request) {
  const url = new URL(req.url);
  const provider = PROVIDERS[url.searchParams.get('provider') ?? ''];
  if (!provider) return json({ error: 'Unknown provider' }, 400);
  const state = randomBytes(24).toString('base64url');
  const back = Buffer.from(safeReturn(url.searchParams.get('return'))).toString('base64url');
  const to = new URL(`${API}/user_management/authorize`);
  to.searchParams.set('client_id', cfg.clientId);
  to.searchParams.set('redirect_uri', `${origin(req)}/api/auth/callback`);
  to.searchParams.set('response_type', 'code');
  to.searchParams.set('provider', provider);
  to.searchParams.set('state', state);
  const headers = new Headers({ 'location': to.toString(), 'cache-control': 'no-store' });
  headers.append('set-cookie', cookie(STATE_COOKIE, `${state}.${back}`, 600));
  return new Response(null, { status: 302, headers });
}

async function callback(cfg: Config, req: Request, started?: SessionStarted) {
  const url = new URL(req.url);
  const [state, back] = (readCookie(req, STATE_COOKIE) ?? '').split('.');
  const returnTo = safeReturn(back ? Buffer.from(back, 'base64url').toString() : null);
  const headers = new Headers({ 'cache-control': 'no-store' });
  headers.append('set-cookie', cookie(STATE_COOKIE, '', 0));
  const fail = (why: string) => {
    headers.set('location', `/signin?error=${encodeURIComponent(why)}&return=${encodeURIComponent(returnTo)}`);
    return new Response(null, { status: 302, headers });
  };
  const code = url.searchParams.get('code');
  if (url.searchParams.get('error')) return fail('Sign-in was cancelled. Try again.');
  if (!code || !state || url.searchParams.get('state') !== state) return fail('That sign-in link expired. Try again.');
  try {
    const a = await authenticate(cfg, req, { grant_type: 'authorization_code', code });
    await noteStarted(started, a);
    headers.append('set-cookie', cookie(COOKIE, a.refreshToken, SESSION_AGE));
    headers.append('set-cookie', hint(true));
    setGithubSession(headers, a);
    headers.set('location', returnTo);
    return new Response(null, { status: 302, headers });
  } catch (e) {
    return fail(e instanceof AuthError ? e.message : FAILED);
  }
}
