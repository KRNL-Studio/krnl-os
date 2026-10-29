// KRNL OS signs people in to what changed? and what's true? (server/sso.ts): the authorize, resume, token, check
// and revoke routes on the real engine, with a stand-in for WorkOS's HTTP API. The contract is KOB-8's design.
// Most tests are what changed?'s, with only it set up; the two apps together are at the end.
import { createHash, randomBytes } from 'node:crypto';
import { MINUTE, RateLimiter } from '@convex-dev/rate-limiter';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { components, internal } from '../convex/_generated/api';
import { sha256 } from '../convex/keys';
import { safeReturn } from '../server/session';
import { handleSso, ssoBackend, type SsoBackend } from '../server/sso';
import { setup } from './setup';

const OS = 'https://os.krnl.studio';
const CHANGES = 'https://changes.krnl.studio';
const CALLBACK = `${CHANGES}/api/auth/krnl/callback`;
const S1 = randomBytes(32).toString('base64url');
const S2 = randomBytes(32).toString('base64url');
const TRUE = 'https://true.krnl.studio';
const TRUE_CALLBACK = `${TRUE}/api/auth/krnl/callback`;
const T1 = randomBytes(32).toString('base64url');
const key = (secret: string) => new TextEncoder().encode(secret);

const user = {
  id: 'user_1',
  email: 'asha@example.com',
  email_verified: true,
  first_name: 'Asha',
  last_name: 'Rao',
  profile_picture_url: null,
};
/** An access token as WorkOS makes it: only the claims matter here, the signature is never read. */
const accessToken = (sid: string | null = 'session_1') =>
  `h.${Buffer.from(JSON.stringify({ sub: 'user_1', ...(sid ? { sid } : {}) })).toString('base64url')}.s`;

type Call = {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Record<string, unknown>;
  auth: string | null;
};
let calls: Call[];
let reply: (call: Call) => Response | Promise<Response>;
let t: ReturnType<typeof setup>;
let backend: SsoBackend;

const sessionRow = (over: Record<string, unknown> = {}) => ({
  object: 'session',
  id: 'session_1',
  user_id: 'user_1',
  status: 'active',
  ended_at: null,
  ...over,
});
/** WorkOS as it answers a healthy account: one refresh token that works, one live session. */
const healthy = (call: Call): Response => {
  if (call.path === '/user_management/authenticate')
    return call.body.refresh_token === 'refresh.1'
      ? Response.json({ user, access_token: accessToken(), refresh_token: 'refresh.2' })
      : Response.json(
          { code: 'invalid_grant', message: 'Refresh token for asha@example.com is not valid.' },
          { status: 400 },
        );
  if (call.method === 'GET' && call.path === '/user_management/users/user_1/sessions')
    return Response.json({ data: [sessionRow()], list_metadata: { before: null, after: null } });
  if (call.path === '/user_management/sessions/revoke') return Response.json({});
  return Response.json({}, { status: 404 });
};

function env(over: Record<string, string> = {}) {
  vi.stubEnv('WORKOS_API_KEY', 'sk_test_key');
  vi.stubEnv('WORKOS_CLIENT_ID', 'client_main');
  vi.stubEnv('ATLAS_PUBLIC_URL', OS);
  vi.stubEnv('WHAT_CHANGED_ORIGIN', CHANGES);
  vi.stubEnv('WHAT_CHANGED_SECRET', S1);
  for (const [name, value] of Object.entries(over)) vi.stubEnv(name, value);
}

/** Records that a sign-in handed this session to this app, as a code made for it does (KOB-134). */
const handOver = (sid: string, clientId = 'what-changed') =>
  t.run((ctx: any) => ctx.db.insert('ssoSessions', { sid, clientId, at: Date.now() }));

/** The backend as the hub builds it, on this test's engine and as seen from one network address. */
function backendFor(ip: string): SsoBackend {
  return ssoBackend((fn, args) => t.withClient(ip).mutation(internal.sso[fn], args));
}

beforeEach(async () => {
  env();
  calls = [];
  reply = healthy;
  t = setup();
  // Most tests are not about the limits, and make more requests than one address is allowed. The limit tests
  // use backendFor() as it is.
  backend = { ...backendFor('203.0.113.1'), limit: async () => ({ ok: true }) };
  // The sessions most tests check and end were handed to what changed? by a sign-in.
  await handOver('session_1');
  await handOver('session_9');
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? 'GET',
      path: url.pathname,
      query: url.searchParams,
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      auth: new Headers(init?.headers).get('authorization'),
    };
    calls.push(call);
    return reply(call);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const run = (req: Request) => handleSso(req, backend) as Promise<Response>;
const get = (path: string, headers: Record<string, string> = {}) => run(new Request(`${OS}${path}`, { headers }));
const cookies = (res: Response) => res.headers.getSetCookie();
const location = (res: Response) => new URL(res.headers.get('location')!, OS);

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}
/** A request from what changed?, with any parameter changed or (null) left out. */
function asked(over: Record<string, string | null> = {}) {
  const proof = pkce();
  const all: Record<string, string | null> = {
    client_id: 'what-changed',
    redirect_uri: CALLBACK,
    response_type: 'code',
    scope: 'openid email profile',
    code_challenge: proof.challenge,
    code_challenge_method: 'S256',
    state: 'state-abc',
    nonce: 'nonce-xyz',
    ...over,
  };
  const query = new URLSearchParams(Object.entries(all).filter((e): e is [string, string] => e[1] !== null));
  return { ...proof, path: `/api/auth/sso/authorize?${query}` };
}
const live = { cookie: 'krnl_session=refresh.1' };
/** The code and state a redirect to what changed? carries. */
const arrived = (res: Response) => {
  const to = location(res);
  return {
    to,
    code: to.searchParams.get('code'),
    state: to.searchParams.get('state'),
    error: to.searchParams.get('error'),
  };
};

const basic = (secret = S1, id = 'what-changed') => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
const exchangeAs = (
  ip: string,
  fields: Record<string, string | undefined>,
  auth: string | null = basic(),
  type = 'form',
) => {
  const given = Object.fromEntries(Object.entries(fields).filter((e): e is [string, string] => e[1] !== undefined));
  return handleSso(
    new Request(`${OS}/api/auth/sso/token`, {
      method: 'POST',
      headers: {
        ...(auth ? { authorization: auth } : {}),
        'content-type': type === 'form' ? 'application/x-www-form-urlencoded' : 'application/json',
      },
      body: type === 'form' ? new URLSearchParams(given).toString() : JSON.stringify(given),
    }),
    backendFor(ip),
  );
};
const exchange = (fields: Record<string, string | undefined>, auth: string | null = basic(), type = 'form') =>
  exchangeAs('203.0.113.1', fields, auth, type);
const post = (route: string, body: unknown, auth: string | null = basic(), ip = '203.0.113.1') =>
  handleSso(
    new Request(`${OS}/api/auth/sso/${route}`, {
      method: 'POST',
      headers: { ...(auth ? { authorization: auth } : {}), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    backendFor(ip),
  ) as Promise<Response>;

/** A whole sign-in that works: the code what changed? is sent back with, and what it needs to exchange it. */
async function signedInRequest(over: Record<string, string | null> = {}) {
  const request = asked(over);
  const res = await get(request.path, live);
  const { code, state } = arrived(res);
  expect(code, 'the request was meant to succeed').toMatch(/^[A-Za-z0-9_-]{43}$/);
  return { ...request, code: code!, state, redirect_uri: over.redirect_uri ?? CALLBACK };
}
const fields = (r: { code: string; verifier: string; redirect_uri: string }) => ({
  grant_type: 'authorization_code',
  code: r.code,
  redirect_uri: r.redirect_uri,
  code_verifier: r.verifier,
});
const rows = () => t.run((ctx: any) => ctx.db.query('ssoCodes').collect()) as Promise<Record<string, unknown>[]>;
const seen = async (res: Response) => ({ status: res.status, body: await res.json() });

/* ---- configuration ---- */

test('with either value unset, or unusable, every route answers 404 and nothing is asked of WorkOS', async () => {
  const routes: [string, string][] = [
    ['GET', '/api/auth/sso/authorize'],
    ['GET', '/api/auth/sso/resume'],
    ['POST', '/api/auth/sso/token'],
    ['POST', '/api/auth/sso/check'],
    ['POST', '/api/auth/sso/revoke'],
    ['GET', '/api/auth/sso/anything'],
    ['POST', '/api/auth/sso/authorize'],
  ];
  const unusable: Record<string, string>[] = [
    { WHAT_CHANGED_ORIGIN: '' },
    { WHAT_CHANGED_SECRET: '' },
    { WHAT_CHANGED_SECRET: ' , ' },
    { WHAT_CHANGED_ORIGIN: 'http://changes.krnl.studio' },
    { WHAT_CHANGED_ORIGIN: `${CHANGES}/` },
    { WHAT_CHANGED_ORIGIN: `${CHANGES}/app` },
    { WHAT_CHANGED_ORIGIN: 'changes.krnl.studio' },
    // A shared secret anyone could guess would let them sign in as anybody, so a short one is no secret at all.
    { WHAT_CHANGED_SECRET: 'short' },
    { WHAT_CHANGED_SECRET: `${S1},short` },
    { WHAT_CHANGED_SECRET: 'x'.repeat(31) },
  ];
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  for (const change of unusable) {
    vi.unstubAllEnvs();
    env(change);
    for (const [method, path] of routes) {
      const res = await run(new Request(`${OS}${path}`, { method, headers: { authorization: basic(), ...live } }));
      expect(res.status, `${method} ${path} with ${Object.keys(change)}`).toBe(404);
      expect(res.headers.get('location')).toBeNull();
    }
  }
  expect(calls).toEqual([]);
  expect(await rows()).toEqual([]);
  // Other paths are not this module's.
  env();
  expect(await handleSso(new Request(`${OS}/api/auth/token`, { method: 'POST' }), backend)).toBeNull();
  expect(await handleSso(new Request(`${OS}/api/auth/ssonet`), backend)).toBeNull();
});

test('a secret of exactly 32 bytes is enough', async () => {
  vi.unstubAllEnvs();
  env({ WHAT_CHANGED_SECRET: 'x'.repeat(32) });
  expect((await get(asked().path, live)).status).toBe(302);
});

/* ---- authorize ---- */

test('a good request with a live session goes back to the callback with a code and the state', async () => {
  const request = asked();
  const res = await get(request.path, live);
  expect(res.status).toBe(302);
  const { to, code, state } = arrived(res);
  expect(to.origin + to.pathname).toBe(CALLBACK);
  expect(state).toBe('state-abc');
  expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect([...to.searchParams.keys()].sort()).toEqual(['code', 'state']);

  // The session was refreshed with WorkOS exactly as /api/auth/token does, and the new token is kept.
  expect(calls).toHaveLength(1);
  expect(calls[0].body).toMatchObject({
    grant_type: 'refresh_token',
    refresh_token: 'refresh.1',
    client_id: 'client_main',
  });
  const set = cookies(res);
  expect(set.find((c) => c.startsWith('krnl_session='))).toMatch(
    /^krnl_session=refresh\.2; Path=\/api\/auth; Max-Age=\d+; HttpOnly; Secure; SameSite=Lax$/,
  );
  expect(set.find((c) => c.startsWith('krnl_signed_in='))).toMatch(/^krnl_signed_in=1; Path=\/; /);

  // Only the hash of the code is kept, with what the exchange must match.
  const [row] = await rows();
  expect(await rows()).toHaveLength(1);
  expect(row).toMatchObject({
    codeHash: await sha256(code!),
    clientId: 'what-changed',
    redirectUri: CALLBACK,
    challenge: request.challenge,
    nonce: 'nonce-xyz',
    sub: 'user_1',
    email: 'asha@example.com',
    name: 'Asha Rao',
    emailVerified: true,
    sid: 'session_1',
  });
  expect(JSON.stringify(row)).not.toContain(code!);
  expect((row.expiresAt as number) - Date.now()).toBeGreaterThan(55_000);
  expect((row.expiresAt as number) - Date.now()).toBeLessThanOrEqual(60_000);
});

test('every response of the hand-off says no-referrer and no-store', async () => {
  const responses = [
    await get(asked().path, live), // a code
    await get(asked().path), // to sign-in
    await get(asked({ prompt: 'none' }).path), // login_required
    await get(asked({ state: null }).path, live), // invalid_request
    await get(asked({ client_id: 'other' }).path, live), // the error page
    await get('/api/auth/sso/resume'), // the error page again
    await post('token', {}, null),
    await post('check', { sub: 'user_1', sid: 'session_1' }),
    await post('revoke', { sid: 'session_1' }),
    await post('revoke', {}, basic('wrong')),
  ];
  for (const res of responses) {
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cache-control')).toBe('no-store');
  }
});

test('an unknown client, or a redirect address that differs in any way, shows an error page and never redirects', async () => {
  const redirects = [
    CALLBACK.toUpperCase(),
    CALLBACK.replace('changes', 'CHANGES'),
    `${CALLBACK}/`,
    `${CALLBACK}?next=/`,
    `${CALLBACK}#x`,
    `${CHANGES}/api/auth/krnl/callback/extra`,
    `${CHANGES}/api/auth/krnl/Callback`,
    `${CHANGES}//api/auth/krnl/callback`,
    `${CHANGES}/api/auth/krnl/callback%2F`,
    CALLBACK.replace('https', 'http'),
    CALLBACK.replace('changes.krnl.studio', 'changes.krnl.studio.evil.example'),
    CALLBACK.replace('changes.krnl.studio', 'changes.krnl.studio@evil.example'),
    CALLBACK.replace('changes.krnl.studio', 'changes.krnl.studio:8443'),
    `${OS}/api/auth/krnl/callback`,
    'https://evil.example/api/auth/krnl/callback',
    ` ${CALLBACK}`,
    '',
    '/api/auth/krnl/callback',
  ];
  const clients = ['What-Changed', 'what-changed ', 'what-changed2', 'atlas_client_abc', 'other', ''];
  const bad = [
    ...redirects.map((redirect_uri) => asked({ redirect_uri })),
    ...clients.map((client_id) => asked({ client_id })),
    asked({ redirect_uri: null }),
    asked({ client_id: null }),
    // The same parameter twice is not one address.
    { path: `${asked().path}&redirect_uri=${encodeURIComponent('https://evil.example/cb')}` },
    { path: `${asked().path}&client_id=other` },
    { path: asked().path.replace('client_id=what-changed', 'client_id=what-changed&client_id=what-changed') },
    { path: '/api/auth/sso/authorize' },
  ];
  for (const request of bad) {
    // Signed in or not, with a prompt or not: nothing is sent anywhere.
    for (const headers of [live, {}]) {
      const res = await get(request.path, headers);
      expect(res.status, request.path).toBe(400);
      expect(res.headers.get('location'), request.path).toBeNull();
      expect(res.headers.get('content-type')).toMatch(/^text\/html/);
      expect(cookies(res), request.path).toEqual([]);
    }
  }
  // WorkOS was not asked, and nothing was kept.
  expect(calls).toEqual([]);
  expect(await rows()).toEqual([]);
});

test('the error page says nothing the request said, and cannot be framed or scripted', async () => {
  const marker = '<script>alert("xss-marker")</script>';
  const res = await get(asked({ client_id: marker, redirect_uri: marker, state: marker }).path, live);
  const html = await res.text();
  expect(html).not.toContain('xss-marker');
  expect(html).not.toContain('evil');
  expect(html).toMatch(/<title>/);
  expect(res.headers.get('x-frame-options')).toBe('DENY');
  const csp = res.headers.get('content-security-policy')!;
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).not.toContain('unsafe-inline');
  // The one style block is allowed by its hash, not by 'unsafe-inline'.
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)![1];
  expect(csp).toContain(`'sha256-${createHash('sha256').update(style).digest('base64')}'`);
  expect(html).not.toMatch(/<script|\son[a-z]+=|javascript:/i);
});

test('each missing or malformed parameter is refused with invalid_request, back to the callback, and nothing is kept', async () => {
  const proof = pkce();
  const cases: Record<string, Record<string, string | null>> = {
    'no response_type': { response_type: null },
    'response_type=token': { response_type: 'token' },
    'response_type=code token': { response_type: 'code token' },
    'response_type=id_token': { response_type: 'id_token' },
    'no code_challenge': { code_challenge: null },
    'a short challenge': { code_challenge: proof.challenge.slice(1) },
    'a long challenge': { code_challenge: `${proof.challenge}A` },
    'a challenge that is not base64url': { code_challenge: `${proof.challenge.slice(1)}+` },
    'a challenge with padding': { code_challenge: `${proof.challenge.slice(1)}=` },
    'no method': { code_challenge_method: null },
    'the plain method': { code_challenge_method: 'plain', code_challenge: proof.verifier },
    'a lower-case method': { code_challenge_method: 's256' },
    'no state': { state: null },
    'an empty state': { state: '' },
    'a state of 201 characters': { state: 'a'.repeat(201) },
    'a state with a space': { state: 'a b' },
    'a state with a line break': { state: 'a\r\nb' },
    'no nonce': { nonce: null },
    'an empty nonce': { nonce: '' },
    'a nonce of 201 characters': { nonce: 'n'.repeat(201) },
    'a nonce with a control character': { nonce: 'n\u0000' },
    'no scope': { scope: null },
    'prompt=login': { prompt: 'login' },
    'prompt=none login': { prompt: 'none login' },
    'prompt=consent': { prompt: 'consent' },
  };
  for (const [name, over] of Object.entries(cases)) {
    for (const headers of [live, {}]) {
      const res = await get(asked(over).path, headers);
      expect(res.status, name).toBe(302);
      const { to, error, code } = arrived(res);
      expect(to.origin + to.pathname, name).toBe(CALLBACK);
      expect(error, name).toBe('invalid_request');
      expect(code, name).toBeNull();
      // The state goes back only when it is itself a good one.
      expect(to.searchParams.get('state'), name).toBe('state' in over ? null : 'state-abc');
      expect(
        cookies(res).filter((c) => c.startsWith('krnl_sso=') && !/Max-Age=0/.test(c)),
        name,
      ).toEqual([]);
    }
  }
  // The same parameter twice is refused, and the state is not echoed because it is not one value.
  for (const name of ['response_type', 'code_challenge', 'code_challenge_method', 'nonce', 'scope']) {
    const request = asked();
    const res = await get(`${request.path}&${name}=${name === 'code_challenge' ? 'x'.repeat(43) : 'openid'}`, live);
    expect(arrived(res).error, name).toBe('invalid_request');
  }
  const twice = arrived(await get(`${asked().path}&state=other`, live));
  expect(twice).toMatchObject({ error: 'invalid_request', state: null });
  // A scope the request must have, or may not ask for.
  for (const scope of ['email profile', 'profile', 'openid offline_access', 'openidx', 'openid  email', ' openid']) {
    const res = await get(asked({ scope }).path, live);
    expect(arrived(res).error, scope).toBe('invalid_scope');
  }
  for (const scope of ['openid', 'openid email', 'email openid profile']) {
    expect((await get(asked({ scope }).path, live)).status, scope).toBe(302);
    expect(arrived(await get(asked({ scope }).path, live)).error, scope).toBeNull();
  }
  // WorkOS was only asked for the good ones, and none of the bad ones was kept.
  expect(calls.length).toBe(6);
  expect((await rows()).length).toBe(6);
});

test('a state of exactly 200 characters, and a nonce of exactly 200, are fine', async () => {
  const res = await get(asked({ state: 's'.repeat(200), nonce: 'n'.repeat(200) }).path, live);
  expect(arrived(res)).toMatchObject({ state: 's'.repeat(200), error: null });
});

test('signed out: the request is kept in a cookie and the browser goes to sign-in, then resume finishes the flow', async () => {
  const request = asked({ state: 'the-state', nonce: 'the-nonce' });
  const res = await get(request.path);
  expect(res.status).toBe(302);
  const to = location(res);
  expect(to.pathname).toBe('/signin');
  expect(to.searchParams.get('return')).toBe('/api/auth/sso/resume');
  expect([...to.searchParams.keys()]).toEqual(['return']);
  expect(to.origin).toBe(OS);
  const kept = cookies(res).find((c) => c.startsWith('krnl_sso='))!;
  expect(kept).toMatch(/^krnl_sso=[A-Za-z0-9_-]+; Path=\/api\/auth; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
  expect(await rows()).toEqual([]);
  expect(calls).toEqual([]);

  // The person signs in (the sign-in routes set krnl_session), and the browser comes back to resume.
  const back = await get('/api/auth/sso/resume', { cookie: `${kept.split(';')[0]}; krnl_session=refresh.1` });
  expect(back.status).toBe(302);
  const { to: callback, code, state } = arrived(back);
  expect(callback.origin + callback.pathname).toBe(CALLBACK);
  expect(state).toBe('the-state');
  expect(cookies(back).find((c) => c.startsWith('krnl_sso='))).toMatch(/^krnl_sso=; .*Max-Age=0/);
  expect(cookies(back).find((c) => c.startsWith('krnl_session='))).toMatch(/^krnl_session=refresh\.2;/);

  // The code is the original request's: the same challenge and nonce.
  const done = await exchange({
    grant_type: 'authorization_code',
    code: code!,
    redirect_uri: CALLBACK,
    code_verifier: request.verifier,
  });
  expect(done.status).toBe(200);
  const { payload } = await jwtVerify(((await done.json()) as { id_token: string }).id_token, key(S1), {
    audience: 'what-changed',
  });
  expect(payload.nonce).toBe('the-nonce');
});

test('a session WorkOS refuses is a signed-out one, and the stale cookie is left alone', async () => {
  const res = await get(asked().path, { cookie: 'krnl_session=refresh.stale' });
  expect(location(res).pathname).toBe('/signin');
  // Another tab may have just rotated that token; clearing the cookie here could undo the new one.
  expect(cookies(res).filter((c) => c.startsWith('krnl_session='))).toEqual([]);
  expect(cookies(res).some((c) => c.startsWith('krnl_sso='))).toBe(true);
  expect(await rows()).toEqual([]);
});

test('prompt=none answers login_required instead of sending anyone to sign-in', async () => {
  for (const headers of [{}, { cookie: 'krnl_session=refresh.stale' }]) {
    const res = await get(asked({ prompt: 'none', state: 'keep-me' }).path, headers);
    expect(res.status).toBe(302);
    const { to, error, state, code } = arrived(res);
    expect(to.origin + to.pathname).toBe(CALLBACK);
    expect({ error, state, code }).toEqual({ error: 'login_required', state: 'keep-me', code: null });
    expect(cookies(res).some((c) => c.startsWith('krnl_sso='))).toBe(false);
  }
  // With a session it carries on as normal.
  expect(arrived(await get(asked({ prompt: 'none' }).path, live)).code).toMatch(/^[A-Za-z0-9_-]{43}$/);
});

test('an email WorkOS has not verified is access_denied, but the rotated session is still kept', async () => {
  for (const email_verified of [false, undefined, 'true', 1]) {
    calls = [];
    reply = (call) =>
      call.path === '/user_management/authenticate'
        ? Response.json({ user: { ...user, email_verified }, access_token: accessToken(), refresh_token: 'refresh.2' })
        : Response.json({});
    const res = await get(asked({ state: 'kept' }).path, live);
    const { to, error, state, code } = arrived(res);
    expect(to.origin + to.pathname, String(email_verified)).toBe(CALLBACK);
    expect({ error, state, code }, String(email_verified)).toEqual({
      error: 'access_denied',
      state: 'kept',
      code: null,
    });
    // WorkOS has already used up refresh.1, so refresh.2 must reach the browser or the person is signed out.
    expect(cookies(res).find((c) => c.startsWith('krnl_session='))).toMatch(/^krnl_session=refresh\.2;/);
  }
  expect(await rows()).toEqual([]);
});

test('WorkOS being down is temporarily_unavailable, and the session cookie is left as it was', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  for (const down of [
    () => new Response('oops', { status: 503 }),
    () => Promise.reject(new TypeError('fetch failed')),
  ]) {
    reply = down as typeof reply;
    const res = await get(asked({ state: 's9' }).path, live);
    expect(arrived(res)).toMatchObject({ error: 'temporarily_unavailable', state: 's9', code: null });
    expect(cookies(res)).toEqual([]);
    // The same, when the person was only going to be sent to sign-in.
    expect(arrived(await get(asked({ prompt: 'none' }).path, live)).error).toBe('temporarily_unavailable');
  }
  expect(await rows()).toEqual([]);
});

test('a session WorkOS vouches for without a user, an email or a session id is not turned into a code', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const broken = [
    { user: { ...user, id: '' }, access_token: accessToken() },
    { user: { ...user, email: '' }, access_token: accessToken() },
    { user, access_token: accessToken(null) },
    { user, access_token: 'not-a-jwt' },
  ];
  for (const body of broken) {
    reply = () => Response.json({ ...body, refresh_token: 'refresh.2' });
    const res = await get(asked().path, live);
    expect(arrived(res).error, JSON.stringify(body)).toBe('server_error');
    // The session still moves on to its new token.
    expect(cookies(res).find((c) => c.startsWith('krnl_session='))).toMatch(/^krnl_session=refresh\.2;/);
  }
  expect(await rows()).toEqual([]);
});

test('an account with no name has an empty one in the code', async () => {
  reply = () =>
    Response.json({
      user: { ...user, first_name: null, last_name: null },
      access_token: accessToken(),
      refresh_token: 'refresh.2',
    });
  await get(asked().path, live);
  expect((await rows())[0].name).toBe('');
  reply = () =>
    Response.json({
      user: { ...user, first_name: 'Asha', last_name: null },
      access_token: accessToken(),
      refresh_token: 'refresh.2',
    });
  await get(asked().path, live);
  expect((await rows()).map((r) => r.name).sort()).toEqual(['', 'Asha']);
});

test('only GET reaches authorize and resume', async () => {
  for (const route of ['authorize', 'resume']) {
    for (const method of ['POST', 'HEAD', 'PUT', 'DELETE']) {
      const res = await run(
        new Request(`${OS}/api/auth/sso/${route}?${asked().path.split('?')[1]}`, { method, headers: live }),
      );
      expect(res.status, `${method} ${route}`).toBe(405);
      expect(res.headers.get('allow')).toBe('GET');
    }
  }
  expect(calls).toEqual([]);
  expect(await rows()).toEqual([]);
});

/* ---- resume ---- */

test('resume without its cookie, or with a spoilt one, shows the error page, and clears the cookie', async () => {
  const good = cookies(await get(asked().path))
    .find((c) => c.startsWith('krnl_sso='))!
    .split(';')[0]
    .split('=')[1];
  const json = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const challenge = pkce().challenge;
  const spoilt = [
    undefined,
    'krnl_sso=',
    'krnl_sso=garbage',
    `krnl_sso=${good.slice(0, 20)}`,
    `krnl_sso=${json({ c: challenge })}`,
    `krnl_sso=${json({ c: 'short', s: 'a', n: 'b' })}`,
    `krnl_sso=${json({ c: challenge, s: 'a'.repeat(201), n: 'b' })}`,
    `krnl_sso=${json({ c: challenge, s: 'a', n: 'b c' })}`,
    `krnl_sso=${json({ c: challenge, s: 5, n: 'b' })}`,
    `krnl_sso=${json([challenge, 'a', 'b'])}`,
    `krnl_sso=${json({ i: 'what-changed', c: challenge, s: 'a', n: 'b' })}${'A'.repeat(5000)}`,
    // A request that does not say which app it came from, or names one that is not set up.
    `krnl_sso=${json({ c: challenge, s: 'a', n: 'b' })}`,
    `krnl_sso=${json({ i: 'other', c: challenge, s: 'a', n: 'b' })}`,
    `krnl_sso=${json({ i: 'whats-true', c: challenge, s: 'a', n: 'b' })}`,
    `krnl_sso=${json({ i: 5, c: challenge, s: 'a', n: 'b' })}`,
  ];
  for (const cookie of spoilt) {
    const res = await get('/api/auth/sso/resume', { cookie: `${cookie ?? ''}; krnl_session=refresh.1` });
    expect(res.status, String(cookie)).toBe(400);
    expect(res.headers.get('location')).toBeNull();
    expect(cookies(res).find((c) => c.startsWith('krnl_sso='))).toMatch(/^krnl_sso=; .*Max-Age=0/);
  }
  expect(await rows()).toEqual([]);
  expect(calls).toEqual([]);
});

test('resume works once: the cookie is cleared, so going back to it fails', async () => {
  const kept = cookies(await get(asked().path))
    .find((c) => c.startsWith('krnl_sso='))!
    .split(';')[0];
  const first = await get('/api/auth/sso/resume', { cookie: `${kept}; krnl_session=refresh.1` });
  expect(arrived(first).code).not.toBeNull();
  // A browser that obeys the cleared cookie sends none.
  expect((await get('/api/auth/sso/resume', { cookie: 'krnl_session=refresh.2' })).status).toBe(400);
});

test('resume with the person still signed out ends the flow with login_required, so sign-in cannot loop', async () => {
  const kept = cookies(await get(asked({ state: 'loop-state' }).path))
    .find((c) => c.startsWith('krnl_sso='))!
    .split(';')[0];
  for (const headers of [{ cookie: kept }, { cookie: `${kept}; krnl_session=refresh.stale` }]) {
    const res = await get('/api/auth/sso/resume', headers);
    expect(arrived(res)).toMatchObject({ error: 'login_required', state: 'loop-state', code: null });
    expect(cookies(res).find((c) => c.startsWith('krnl_sso='))).toMatch(/^krnl_sso=; .*Max-Age=0/);
    expect(cookies(res).some((c) => c.startsWith('krnl_sso=') && !/Max-Age=0/.test(c))).toBe(false);
  }
});

test('resume applies the same checks: an unverified email is access_denied', async () => {
  const kept = cookies(await get(asked({ state: 's1' }).path))
    .find((c) => c.startsWith('krnl_sso='))!
    .split(';')[0];
  reply = (call) =>
    call.path === '/user_management/authenticate'
      ? Response.json({
          user: { ...user, email_verified: false },
          access_token: accessToken(),
          refresh_token: 'refresh.2',
        })
      : Response.json({});
  const res = await get('/api/auth/sso/resume', { cookie: `${kept}; krnl_session=refresh.1` });
  expect(arrived(res)).toMatchObject({ error: 'access_denied', state: 's1' });
  expect(await rows()).toEqual([]);
});

test('resume follows the configuration as it is now: the cookie cannot carry a redirect address', async () => {
  const kept = cookies(await get(asked().path))
    .find((c) => c.startsWith('krnl_sso='))!
    .split(';')[0];
  expect(Buffer.from(kept.split('=')[1], 'base64url').toString()).not.toContain('http');
});

test('only the resume path is allowed to return into /api/', () => {
  expect(safeReturn('/api/auth/sso/resume')).toBe('/api/auth/sso/resume');
  for (const bad of [
    '/api/auth/sso/resume?x=1',
    '/api/auth/sso/resume/',
    '/api/auth/sso/resume#x',
    '/api/auth/sso/Resume',
    '/api/auth/sso/authorize',
    '/api/auth/signout',
    '/api/auth/sso/resumex',
    '/api/auth/sso/resume ',
    '//api/auth/sso/resume',
    'api/auth/sso/resume',
    'https://os.krnl.studio/api/auth/sso/resume',
  ])
    expect(safeReturn(bad), bad).toBe('/');
});

/* ---- token ---- */

test('a code works once: the first exchange answers a bearer ID token, the second is invalid_grant', async () => {
  const r = await signedInRequest();
  const first = await exchange(fields(r));
  expect(first!.status).toBe(200);
  expect(first!.headers.get('cache-control')).toBe('no-store');
  expect(first!.headers.get('pragma')).toBe('no-cache');
  expect(first!.headers.get('content-type')).toMatch(/^application\/json/);
  const body = (await first!.json()) as Record<string, unknown>;
  expect(Object.keys(body).sort()).toEqual(['expires_in', 'id_token', 'token_type']);
  expect(body).toMatchObject({ token_type: 'Bearer', expires_in: 300 });

  const second = await exchange(fields(r));
  expect(await seen(second!)).toEqual({ status: 400, body: { error: 'invalid_grant' } });
  expect(await rows()).toEqual([]);
});

test('two exchanges at the same moment cannot both succeed', async () => {
  const r = await signedInRequest();
  const results = await Promise.all(Array.from({ length: 6 }, () => exchange(fields(r))));
  expect(results.map((res) => res!.status).sort()).toEqual([200, 400, 400, 400, 400, 400]);
});

test('the ID token verifies with the secret and carries exactly the agreed claims', async () => {
  const r = await signedInRequest({ nonce: 'n-123' });
  const before = Math.floor(Date.now() / 1000);
  const res = await exchange(fields(r));
  const { id_token } = (await res!.json()) as { id_token: string };

  expect(decodeProtectedHeader(id_token)).toEqual({ alg: 'HS256', typ: 'JWT' });
  const { payload } = await jwtVerify(id_token, key(S1), {
    issuer: OS,
    audience: 'what-changed',
    algorithms: ['HS256'],
    typ: 'JWT',
  });
  expect(Object.keys(payload).sort()).toEqual([
    'aud',
    'email',
    'email_verified',
    'exp',
    'iat',
    'iss',
    'name',
    'nonce',
    'sid',
    'sub',
  ]);
  expect(payload).toMatchObject({
    iss: OS,
    aud: 'what-changed',
    nonce: 'n-123',
    sub: 'user_1',
    email: 'asha@example.com',
    email_verified: true,
    name: 'Asha Rao',
    sid: 'session_1',
  });
  expect(payload.iat).toBeGreaterThanOrEqual(before);
  expect(payload.iat).toBeLessThanOrEqual(before + 5);
  expect(payload.exp).toBe(payload.iat! + 300);
  // Not signed with anything else, and no other secret verifies it.
  await expect(jwtVerify(id_token, key(S2))).rejects.toThrow();
  await expect(jwtVerify(id_token, key(S1), { audience: 'someone-else' })).rejects.toThrow();
});

test('the issuer is the configured public address of this deployment', async () => {
  vi.unstubAllEnvs();
  env({ ATLAS_PUBLIC_URL: 'https://os.example.org/' });
  const r = await signedInRequest();
  const { id_token } = (await (await exchange(fields(r)))!.json()) as { id_token: string };
  expect((await jwtVerify(id_token, key(S1))).payload.iss).toBe('https://os.example.org');
});

test('a code is dead after 60 seconds, and the attempt uses it up', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const late = await signedInRequest();
  vi.setSystemTime(Date.now() + 61_000);
  expect(await seen((await exchange(fields(late)))!)).toEqual({ status: 400, body: { error: 'invalid_grant' } });
  expect(await rows()).toEqual([]);

  vi.setSystemTime(Date.now() + 1_000);
  const inTime = await signedInRequest();
  vi.setSystemTime(Date.now() + 59_000);
  expect((await exchange(fields(inTime)))!.status).toBe(200);

  // The edge itself: at 60 seconds it is over.
  const edge = await signedInRequest();
  vi.setSystemTime(Date.now() + 60_000);
  expect((await exchange(fields(edge)))!.status).toBe(400);
});

test('a wrong verifier, redirect address or code fails, and the failed try still uses the code up', async () => {
  const wrongRedirects = [`${CALLBACK}/`, CALLBACK.toUpperCase(), `${CALLBACK}?a=1`, 'https://evil.example/cb', ''];
  for (const bad of [
    { code_verifier: pkce().verifier },
    { code_verifier: `${'A'.repeat(42)}` },
    { code_verifier: 'x'.repeat(129) },
    { code_verifier: '' },
    ...wrongRedirects.map((redirect_uri) => ({ redirect_uri })),
  ]) {
    const r = await signedInRequest();
    const wrong = await exchange({ ...fields(r), ...bad });
    expect(wrong!.status, JSON.stringify(bad)).toBe(400);
    const error = ((await wrong!.json()) as { error: string }).error;
    // A missing value is a malformed request; anything given and wrong is a bad grant.
    expect(error, JSON.stringify(bad)).toBe(Object.values(bad)[0] === '' ? 'invalid_request' : 'invalid_grant');
    if (error === 'invalid_grant') {
      // The right values afterwards find nothing: the code was spent on the wrong ones.
      expect(await seen((await exchange(fields(r)))!), JSON.stringify(bad)).toEqual({
        status: 400,
        body: { error: 'invalid_grant' },
      });
    }
  }
  const other = pkce();
  const r = await signedInRequest();
  expect((await exchange({ ...fields(r), code: other.verifier.padEnd(43, 'A').slice(0, 43) }))!.status).toBe(400);
  expect((await exchange(fields(r)))!.status).toBe(200);
});

test('a code made for another client is refused', async () => {
  const proof = pkce();
  const code = randomBytes(32).toString('base64url');
  await backend.issue({
    codeHash: await sha256(code),
    clientId: 'someone-else',
    redirectUri: CALLBACK,
    challenge: proof.challenge,
    nonce: 'n',
    sub: 'user_1',
    email: 'asha@example.com',
    name: 'Asha',
    emailVerified: true,
    sid: 'session_1',
  });
  const res = await exchange({
    grant_type: 'authorization_code',
    code,
    redirect_uri: CALLBACK,
    code_verifier: proof.verifier,
  });
  expect(await seen(res!)).toEqual({ status: 400, body: { error: 'invalid_grant' } });
});

test('a client that is not authenticated is invalid_client, and the code is not touched', async () => {
  const r = await signedInRequest();
  const refused: [string, string | null][] = [
    ['no authorization', null],
    ['a wrong secret', basic('x'.repeat(40))],
    ['the secret with one character changed', basic(`${S1.slice(0, -1)}${S1.endsWith('A') ? 'B' : 'A'}`)],
    ['a prefix of the secret', basic(S1.slice(0, 20))],
    ['the secret with more on the end', basic(`${S1}x`)],
    ['an empty secret', basic('')],
    ['the wrong client id', basic(S1, 'someone-else')],
    ['the client id in other case', basic(S1, 'What-Changed')],
    ['a bearer token', `Bearer ${S1}`],
    ['the secret as a bearer token in Basic', `Basic ${S1}`],
    ['no colon', `Basic ${Buffer.from('what-changed').toString('base64')}`],
    ['not base64', 'Basic !!!'],
    ['an empty header', 'Basic '],
  ];
  for (const [name, auth] of refused) {
    const res = await exchange(fields(r), auth);
    expect(res!.status, name).toBe(401);
    expect(await res!.json(), name).toEqual({ error: 'invalid_client' });
    expect(res!.headers.get('www-authenticate'), name).toMatch(/^Basic /);
  }
  // Credentials in the body are not accepted instead of the header.
  const inBody = await exchange({ ...fields(r), client_id: 'what-changed', client_secret: S1 }, null);
  expect(inBody!.status).toBe(401);
  // None of it spent the code.
  expect((await exchange(fields(r)))!.status).toBe(200);
});

test('during a rotation either listed secret is accepted for client auth, and the first one signs', async () => {
  vi.unstubAllEnvs();
  env({ WHAT_CHANGED_SECRET: ` ${S1} , ${S2} ` });
  for (const secret of [S1, S2]) {
    const r = await signedInRequest();
    const res = await exchange(fields(r), basic(secret));
    expect(res!.status, secret).toBe(200);
    const { id_token } = (await res!.json()) as { id_token: string };
    await jwtVerify(id_token, key(S1));
    await expect(jwtVerify(id_token, key(S2))).rejects.toThrow();
  }
  const r = await signedInRequest();
  expect((await exchange(fields(r), basic(randomBytes(32).toString('base64url'))))!.status).toBe(401);
  // After the rotation the old secret is simply taken off the list.
  vi.unstubAllEnvs();
  env({ WHAT_CHANGED_SECRET: S2 });
  expect((await exchange(fields(r), basic(S1)))!.status).toBe(401);
  expect((await exchange(fields(r), basic(S2)))!.status).toBe(200);
});

test('a client secret is read as written, including characters that need escaping in a URL', async () => {
  const odd = `${S1}+/=:%`;
  vi.unstubAllEnvs();
  env({ WHAT_CHANGED_SECRET: odd });
  const r = await signedInRequest();
  expect((await exchange(fields(r), basic(odd)))!.status).toBe(200);
});

test('the request is checked: grant type, fields, content type and size', async () => {
  const r = await signedInRequest();
  const missing = ['grant_type', 'code', 'redirect_uri', 'code_verifier'] as const;
  for (const name of missing) {
    const res = await exchange({ ...fields(r), [name]: undefined });
    expect(await seen(res!), name).toEqual({ status: 400, body: { error: 'invalid_request' } });
  }
  for (const grant_type of ['refresh_token', 'password', 'client_credentials', 'Authorization_Code', '']) {
    expect(await seen((await exchange({ ...fields(r), grant_type }))!), grant_type).toEqual({
      status: 400,
      body: { error: 'invalid_request' },
    });
  }
  // A client_id in the body must be the client that authenticated.
  expect((await exchange({ ...fields(r), client_id: 'someone-else' }))!.status).toBe(400);
  // A form with a field twice is not one value.
  const twice = await run(
    new Request(`${OS}/api/auth/sso/token`, {
      method: 'POST',
      headers: { 'authorization': basic(), 'content-type': 'application/x-www-form-urlencoded' },
      body: `${new URLSearchParams(fields(r))}&code=other`,
    }),
  );
  expect(await seen(twice)).toEqual({ status: 400, body: { error: 'invalid_request' } });
  for (const [type, body] of [
    ['text/plain', new URLSearchParams(fields(r)).toString()],
    ['application/xml', '<a/>'],
    ['application/json', '[1]'],
    ['application/json', 'not json'],
    ['application/json', JSON.stringify({ ...fields(r), code: 5 })],
    ['application/x-www-form-urlencoded', 'x='.padEnd(9000, 'a')],
  ] as const) {
    const res = await run(
      new Request(`${OS}/api/auth/sso/token`, {
        method: 'POST',
        headers: { 'authorization': basic(), 'content-type': type },
        body,
      }),
    );
    expect(await seen(res), `${type} ${body.slice(0, 20)}`).toEqual({
      status: 400,
      body: { error: 'invalid_request' },
    });
  }
  // None of that spent the code, and JSON is accepted as well as a form.
  expect((await exchange(fields(r), basic(), 'json'))!.status).toBe(200);
  expect((await run(new Request(`${OS}/api/auth/sso/token`, { headers: { authorization: basic() } }))).status).toBe(
    405,
  );
});

test('a form body with the charset parameter is still a form', async () => {
  const r = await signedInRequest();
  const res = await run(
    new Request(`${OS}/api/auth/sso/token`, {
      method: 'POST',
      headers: { 'authorization': basic(), 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body: new URLSearchParams(fields(r)).toString(),
    }),
  );
  expect(res.status).toBe(200);
});

/* ---- tidying up ---- */

test('codes left behind are removed by the next code that is made', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  await signedInRequest();
  await signedInRequest();
  await signedInRequest();
  expect(await rows()).toHaveLength(3);
  // Ten minutes on, which is further than any other test in this file has moved the clock: the engine never
  // gives a row an earlier creation time than the last one it made.
  vi.setSystemTime(Date.now() + 10 * 60_000);
  await signedInRequest();
  expect(await rows()).toHaveLength(1);
});

/* ---- check ---- */

const sessions = (pages: Record<string, unknown>[][]) => (call: Call) => {
  if (call.method === 'GET' && call.path === '/user_management/users/user_1/sessions') {
    const page = Number(call.query.get('after')?.replace('cursor_', '') ?? 0);
    return Response.json({
      data: pages[page] ?? [],
      list_metadata: { before: null, after: page + 1 < pages.length ? `cursor_${page + 1}` : null },
    });
  }
  return Response.json({}, { status: 404 });
};

test('check says whether the session is live, from what WorkOS lists for that user', async () => {
  const res = await post('check', { sub: 'user_1', sid: 'session_1' });
  expect(await seen(res)).toEqual({ status: 200, body: { active: true } });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    method: 'GET',
    path: '/user_management/users/user_1/sessions',
    auth: 'Bearer sk_test_key',
  });
});

test('check: ended, expired, revoked and unknown sessions are not active', async () => {
  const cases: [string, Record<string, unknown>[]][] = [
    ['ended', [sessionRow({ ended_at: '2026-10-24T10:00:00.000Z' })]],
    ['status revoked', [sessionRow({ status: 'revoked' })]],
    ['status expired', [sessionRow({ status: 'expired' })]],
    ['active but with an end', [sessionRow({ status: 'active', ended_at: '2026-10-24T10:00:00.000Z' })]],
    ['an odd status', [sessionRow({ status: 'Active' })]],
    ['not in the list', [sessionRow({ id: 'session_2' })]],
    ['an empty list', []],
  ];
  for (const [name, data] of cases) {
    reply = sessions([data]);
    expect(await seen(await post('check', { sub: 'user_1', sid: 'session_1' })), name).toEqual({
      status: 200,
      body: { active: false },
    });
  }
});

test('check follows the cursor and finds a session on a later page', async () => {
  reply = sessions([[sessionRow({ id: 'a' })], [sessionRow({ id: 'b' })], [sessionRow()]]);
  expect(await seen(await post('check', { sub: 'user_1', sid: 'session_1' }))).toEqual({
    status: 200,
    body: { active: true },
  });
  expect(calls.map((c) => c.query.get('after'))).toEqual([null, 'cursor_1', 'cursor_2']);
});

test('check stops after 10 pages', async () => {
  reply = sessions(Array.from({ length: 30 }, (_, i) => [sessionRow({ id: `other_${i}` })]));
  expect(await seen(await post('check', { sub: 'user_1', sid: 'session_1' }))).toEqual({
    status: 200,
    body: { active: false },
  });
  expect(calls).toHaveLength(10);
});

test('check: WorkOS being unreachable or confused is 502, never active:false', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const failures: [string, () => Response | Promise<Response>][] = [
    ['a 500', () => new Response('oops', { status: 500 })],
    ['a 503', () => Response.json({ code: 'unavailable' }, { status: 503 })],
    ['a refused connection', () => Promise.reject(new TypeError('fetch failed'))],
    ['our key being refused', () => Response.json({ code: 'unauthorized' }, { status: 401 })],
    ['a forbidden', () => Response.json({ code: 'forbidden' }, { status: 403 })],
    ['a rate limit', () => Response.json({ code: 'rate_limit_exceeded' }, { status: 429 })],
    ['a body that is not JSON', () => new Response('<html>', { status: 200 })],
    ['a list that is not a list', () => Response.json({ data: 'nope' })],
    ['no list', () => Response.json({})],
  ];
  for (const [name, answer] of failures) {
    reply = answer as typeof reply;
    const res = await post('check', { sub: 'user_1', sid: 'session_1' });
    expect(res.status, name).toBe(502);
    expect(((await res.json()) as Record<string, unknown>).active, name).toBeUndefined();
  }
  // A failure on a later page is no better.
  reply = (call) =>
    call.query.get('after')
      ? new Response('oops', { status: 500 })
      : Response.json({ data: [sessionRow({ id: 'a' })], list_metadata: { after: 'cursor_1' } });
  expect((await post('check', { sub: 'user_1', sid: 'session_1' })).status).toBe(502);
});

test('check: a user WorkOS does not know has no live session', async () => {
  reply = () => Response.json({ code: 'entity_not_found', message: 'User not found' }, { status: 404 });
  expect(await seen(await post('check', { sub: 'user_1', sid: 'session_1' }))).toEqual({
    status: 200,
    body: { active: false },
  });
});

test('check needs the client secret and a well-formed sub and sid', async () => {
  expect((await post('check', { sub: 'user_1', sid: 'session_1' }, null)).status).toBe(401);
  expect((await post('check', { sub: 'user_1', sid: 'session_1' }, basic('x'.repeat(40)))).status).toBe(401);
  expect(calls).toEqual([]);
  const bad = [
    {},
    { sub: 'user_1' },
    { sid: 'session_1' },
    { sub: 5, sid: 'session_1' },
    { sub: '', sid: 'session_1' },
    { sub: 'user_1', sid: '' },
    { sub: 'user_1/../../x', sid: 'session_1' },
    { sub: 'user_1?limit=1', sid: 'session_1' },
    { sub: 'user_1#', sid: 'session_1' },
    { sub: 'user 1', sid: 'session_1' },
    { sub: 'a'.repeat(101), sid: 'session_1' },
    { sub: 'user_1', sid: 'a'.repeat(101) },
    { sub: ['user_1'], sid: 'session_1' },
  ];
  for (const body of bad)
    expect(await seen(await post('check', body)), JSON.stringify(body)).toEqual({
      status: 400,
      body: { error: 'invalid_request' },
    });
  expect(calls).toEqual([]);
  // A form works too.
  const form = await run(
    new Request(`${OS}/api/auth/sso/check`, {
      method: 'POST',
      headers: { 'authorization': basic(), 'content-type': 'application/x-www-form-urlencoded' },
      body: 'sub=user_1&sid=session_1',
    }),
  );
  expect(await seen(form)).toEqual({ status: 200, body: { active: true } });
});

/* ---- revoke ---- */

test('revoke ends the WorkOS session', async () => {
  const res = await post('revoke', { sid: 'session_9' });
  expect(await seen(res)).toEqual({ status: 200, body: { ok: true } });
  expect(calls).toEqual([
    {
      method: 'POST',
      path: '/user_management/sessions/revoke',
      query: expect.anything(),
      body: { session_id: 'session_9' },
      auth: 'Bearer sk_test_key',
    },
  ]);
});

test('revoke needs the client secret and a session id, and says 502 when WorkOS cannot be reached', async () => {
  expect((await post('revoke', { sid: 'session_9' }, null)).status).toBe(401);
  expect((await post('revoke', { sid: 'session_9' }, basic('x'.repeat(40)))).status).toBe(401);
  for (const body of [
    {},
    { sid: '' },
    { sid: 5 },
    { sid: 'a/b' },
    { sid: 'a'.repeat(101) },
    { session_id: 'session_9' },
  ])
    expect(await seen(await post('revoke', body)), JSON.stringify(body)).toEqual({
      status: 400,
      body: { error: 'invalid_request' },
    });
  expect(calls).toEqual([]);

  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  for (const answer of [
    () => new Response('oops', { status: 500 }),
    () => Promise.reject(new TypeError('fetch failed')),
    () => Response.json({ code: 'unauthorized' }, { status: 401 }),
  ]) {
    reply = answer as typeof reply;
    expect((await post('revoke', { sid: 'session_9' })).status).toBe(502);
  }
  // A session that is already gone is as revoked as it can be.
  reply = () => Response.json({ code: 'entity_not_found' }, { status: 404 });
  expect(await seen(await post('revoke', { sid: 'session_9' }))).toEqual({ status: 200, body: { ok: true } });
});

test('a WorkOS refusal in its own words never reaches the caller', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  reply = () =>
    Response.json(
      { code: 'weird', message: 'The user asha@example.com is locked out. sk_live_abc123' },
      { status: 400 },
    );
  for (const res of [
    await post('check', { sub: 'user_1', sid: 'session_1' }),
    await post('revoke', { sid: 'session_1' }),
    await get(asked().path, live),
  ]) {
    const text = (await res.text()) + (res.headers.get('location') ?? '');
    expect(text).not.toContain('asha@example.com');
    expect(text).not.toContain('sk_live');
    expect(text).not.toContain('locked out');
  }
});

/* ---- limits ---- */

test('authorize and resume are limited by the caller address, and someone else is not held up', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const one = backendFor('198.51.100.7');
  const other = backendFor('198.51.100.8');
  const via = (b: SsoBackend, path: string) => handleSso(new Request(`${OS}${path}`), b) as Promise<Response>;
  const statuses: number[] = [];
  for (let i = 0; i < 60; i++) statuses.push((await via(one, asked({ client_id: 'x' }).path)).status);
  expect(new Set(statuses)).toEqual(new Set([400]));
  const refused = await via(one, asked().path);
  expect(refused.status).toBe(429);
  expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(refused.headers.get('location')).toBeNull();
  expect(refused.headers.get('referrer-policy')).toBe('no-referrer');
  // Resume draws on the same allowance, and a bad request does not get past it.
  expect((await via(one, '/api/auth/sso/resume')).status).toBe(429);
  expect((await via(other, asked({ client_id: 'x' }).path)).status).toBe(400);
  expect(calls).toEqual([]);
});

test('token, check and revoke are limited by the caller address before the secret is looked at', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const statuses: number[] = [];
  for (let i = 0; i < 120; i++) statuses.push((await post('check', {}, null, '198.51.100.20')).status);
  expect(new Set(statuses)).toEqual(new Set([401]));
  const refused = await post('check', { sub: 'user_1', sid: 'session_1' }, basic(), '198.51.100.20');
  expect(await seen(refused)).toEqual({ status: 429, body: { error: 'temporarily_unavailable' } });
  expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
  // The same address is out for every one of them, including a right secret.
  expect((await post('revoke', { sid: 's' }, basic(), '198.51.100.20')).status).toBe(429);
  expect((await exchangeAs('198.51.100.20', {}, basic()))!.status).toBe(429);
  // Another address, with the right secret, gets through.
  expect((await post('check', { sub: 'user_1', sid: 'session_1' }, basic(), '198.51.100.21')).status).toBe(200);
});

test('the client is limited as well, apart for each call', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  // The client's own allowance for revoke runs out without touching check.
  const ips = Array.from({ length: 12 }, (_, i) => `192.0.2.${i + 1}`);
  let refused = 0;
  for (let i = 0; i < 130; i++) {
    const res = await post('revoke', { sid: `s${i}` }, basic(), ips[i % ips.length]);
    if (res.status === 429) refused++;
  }
  expect(refused).toBeGreaterThan(0);
  expect(await seen(await post('revoke', { sid: 'again' }, basic(), '192.0.2.200'))).toEqual({
    status: 429,
    body: { error: 'temporarily_unavailable' },
  });
  expect((await post('check', { sub: 'user_1', sid: 'session_1' }, basic(), '192.0.2.201')).status).toBe(200);
});

test('there is a ceiling over every caller together, so a flood from many addresses stops too', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  // Nearly all of the service's allowance for a minute is used up by other callers.
  const ceiling = new RateLimiter(components.rateLimiter, {
    ssoAll: { kind: 'token bucket', rate: 1200, period: MINUTE, capacity: 1200 },
  });
  await t.run((ctx: any) => ceiling.limit(ctx, 'ssoAll', { count: 1199 }));
  // The next request, from an address that has asked for nothing before, uses the last of it.
  expect((await post('check', { sub: 'user_1', sid: 'session_1' }, basic(), '198.51.100.50')).status).toBe(200);
  // And the one after is refused, with the right secret, from another new address.
  const refused = await post('check', { sub: 'user_1', sid: 'session_1' }, basic(), '198.51.100.51');
  expect(await seen(refused)).toEqual({ status: 429, body: { error: 'temporarily_unavailable' } });
  expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
  // Authorize is not part of that ceiling: it is limited by address alone.
  const authorized = await handleSso(
    new Request(`${OS}${asked().path}`, { headers: live }),
    backendFor('198.51.100.53'),
  );
  expect(arrived(authorized!).code).not.toBeNull();
  // A minute later there is room again.
  vi.setSystemTime(Date.now() + 61_000);
  expect((await post('check', { sub: 'user_1', sid: 'session_1' }, basic(), '198.51.100.52')).status).toBe(200);
});

/* ---- two apps ---- */

/** Both apps set up: what changed? as env() has it, and what's true? with its own address and secret. */
function bothApps(over: Record<string, string> = {}) {
  vi.unstubAllEnvs();
  env({ WHATS_TRUE_ORIGIN: TRUE, WHATS_TRUE_SECRET: T1, ...over });
}
const fromTrue = { client_id: 'whats-true', redirect_uri: TRUE_CALLBACK };
const asTrue = (secret = T1) => basic(secret, 'whats-true');

test("what's true? signs in the same way, with its own client id, address and secret", async () => {
  bothApps();
  const r = await signedInRequest({ ...fromTrue, nonce: 'true-nonce' });
  const [row] = await rows();
  expect(row).toMatchObject({ codeHash: await sha256(r.code), clientId: 'whats-true', redirectUri: TRUE_CALLBACK });

  const res = await exchange(fields(r), asTrue());
  expect(res!.status).toBe(200);
  const { id_token } = (await res!.json()) as { id_token: string };
  const { payload } = await jwtVerify(id_token, key(T1), { issuer: OS, audience: 'whats-true', algorithms: ['HS256'] });
  expect(payload).toMatchObject({ aud: 'whats-true', nonce: 'true-nonce', sub: 'user_1', sid: 'session_1' });
  // Only its own secret verifies it, and it is no good to what changed?.
  await expect(jwtVerify(id_token, key(S1))).rejects.toThrow();
  await expect(jwtVerify(id_token, key(T1), { audience: 'what-changed' })).rejects.toThrow();

  // And its server checks and ends sessions with the same secret.
  expect(await seen(await post('check', { sub: 'user_1', sid: 'session_1' }, asTrue()))).toEqual({
    status: 200,
    body: { active: true },
  });
  expect(await seen(await post('revoke', { sid: 'session_1' }, asTrue()))).toEqual({ status: 200, body: { ok: true } });

  // what changed? is unchanged beside it.
  const changed = await signedInRequest();
  const theirs = (await (await exchange(fields(changed)))!.json()) as { id_token: string };
  expect((await jwtVerify(theirs.id_token, key(S1), { audience: 'what-changed' })).payload.aud).toBe('what-changed');
  await expect(jwtVerify(theirs.id_token, key(T1))).rejects.toThrow();
});

test('an app cannot check or end a session handed only to the other, and the reverse (KOB-134)', async () => {
  bothApps();
  // session_1 went to what changed? (beforeEach). To what's true? it is not live and not its to end, and WorkOS
  // is not asked.
  expect(await seen(await post('check', { sub: 'user_1', sid: 'session_1' }, asTrue()))).toEqual({
    status: 200,
    body: { active: false },
  });
  expect(await seen(await post('revoke', { sid: 'session_1' }, asTrue()))).toEqual({
    status: 400,
    body: { error: 'invalid_grant' },
  });
  expect(calls).toEqual([]);

  // A sign-in to what's true? on another session hands that one to what's true? alone.
  reply = (call) => {
    if (call.path === '/user_management/authenticate')
      return Response.json({ user, access_token: accessToken('session_2'), refresh_token: 'refresh.2' });
    if (call.method === 'GET' && call.path === '/user_management/users/user_1/sessions')
      return Response.json({
        data: [sessionRow(), sessionRow({ id: 'session_2' })],
        list_metadata: { before: null, after: null },
      });
    return healthy(call);
  };
  const r = await signedInRequest(fromTrue);
  const { id_token } = (await (await exchange(fields(r), asTrue()))!.json()) as { id_token: string };
  expect((await jwtVerify(id_token, key(T1), { audience: 'whats-true' })).payload.sid).toBe('session_2');
  calls = [];
  expect(await seen(await post('check', { sub: 'user_1', sid: 'session_2' }))).toEqual({
    status: 200,
    body: { active: false },
  });
  expect(await seen(await post('revoke', { sid: 'session_2' }))).toEqual({
    status: 400,
    body: { error: 'invalid_grant' },
  });
  expect(calls).toEqual([]);

  // Each app still checks and ends its own.
  expect(await seen(await post('check', { sub: 'user_1', sid: 'session_2' }, asTrue()))).toEqual({
    status: 200,
    body: { active: true },
  });
  expect(await seen(await post('check', { sub: 'user_1', sid: 'session_1' }))).toEqual({
    status: 200,
    body: { active: true },
  });
  expect(await seen(await post('revoke', { sid: 'session_2' }, asTrue()))).toEqual({ status: 200, body: { ok: true } });
  expect(await seen(await post('revoke', { sid: 'session_1' }))).toEqual({ status: 200, body: { ok: true } });
  // An ended session is nobody's to ask about any more.
  calls = [];
  expect(await seen(await post('check', { sub: 'user_1', sid: 'session_2' }, asTrue()))).toEqual({
    status: 200,
    body: { active: false },
  });
  expect(calls).toEqual([]);
});

test("a session one person signed in to both apps with is both apps' to check", async () => {
  bothApps();
  // The same KRNL OS sign-in hands session_1 to what's true? as well.
  const r = await signedInRequest(fromTrue);
  expect((await exchange(fields(r), asTrue()))!.status).toBe(200);
  for (const auth of [basic(), asTrue()])
    expect(await seen(await post('check', { sub: 'user_1', sid: 'session_1' }, auth))).toEqual({
      status: 200,
      body: { active: true },
    });
});

test('signed out, the kept request remembers which app it came from, and goes back there', async () => {
  bothApps();
  const request = asked({ ...fromTrue, state: 'true-state' });
  const kept = cookies(await get(request.path))
    .find((c) => c.startsWith('krnl_sso='))!
    .split(';')[0];
  const back = await get('/api/auth/sso/resume', { cookie: `${kept}; krnl_session=refresh.1` });
  const { to, code, state } = arrived(back);
  expect(to.origin + to.pathname).toBe(TRUE_CALLBACK);
  expect(state).toBe('true-state');
  expect((await rows())[0]).toMatchObject({ clientId: 'whats-true', redirectUri: TRUE_CALLBACK });
  const r = { code: code!, verifier: request.verifier, redirect_uri: TRUE_CALLBACK };
  expect((await exchange(fields(r), asTrue()))!.status).toBe(200);

  // A request kept for what's true? is spoilt once what's true? is no longer set up.
  const again = cookies(await get(asked(fromTrue).path))
    .find((c) => c.startsWith('krnl_sso='))!
    .split(';')[0];
  vi.unstubAllEnvs();
  env();
  const stale = await get('/api/auth/sso/resume', { cookie: `${again}; krnl_session=refresh.1` });
  expect(stale.status).toBe(400);
  expect(stale.headers.get('location')).toBeNull();
});

test("a client id with the other app's address is not a known client", async () => {
  bothApps();
  for (const over of [
    { client_id: 'whats-true', redirect_uri: CALLBACK },
    { client_id: 'what-changed', redirect_uri: TRUE_CALLBACK },
    { client_id: 'whats-true', redirect_uri: `${TRUE_CALLBACK}/` },
    { client_id: 'Whats-True', redirect_uri: TRUE_CALLBACK },
  ]) {
    const res = await get(asked(over).path, live);
    expect(res.status, JSON.stringify(over)).toBe(400);
    expect(res.headers.get('location')).toBeNull();
  }
  expect(calls).toEqual([]);
  expect(await rows()).toEqual([]);
});

test('a code made for one app cannot be traded by the other, and the try uses it up', async () => {
  bothApps();
  // what changed?'s code, offered by what's true?, with either address.
  for (const redirect_uri of [CALLBACK, TRUE_CALLBACK]) {
    const r = await signedInRequest();
    expect(await seen((await exchange({ ...fields(r), redirect_uri }, asTrue()))!), redirect_uri).toEqual({
      status: 400,
      body: { error: 'invalid_grant' },
    });
    expect((await exchange(fields(r)))!.status, redirect_uri).toBe(400);
  }
  // And the other way round.
  for (const redirect_uri of [TRUE_CALLBACK, CALLBACK]) {
    const r = await signedInRequest(fromTrue);
    expect(await seen((await exchange({ ...fields(r), redirect_uri }))!), redirect_uri).toEqual({
      status: 400,
      body: { error: 'invalid_grant' },
    });
    expect((await exchange(fields(r), asTrue()))!.status, redirect_uri).toBe(400);
  }
  expect(await rows()).toEqual([]);
});

test("one app's secret does not authenticate the other, at any of the server calls", async () => {
  bothApps();
  const r = await signedInRequest(fromTrue);
  const crossed = [basic(T1, 'what-changed'), basic(S1, 'whats-true'), basic(`${S1}${T1}`, 'whats-true')];
  for (const auth of crossed) {
    expect((await exchange(fields(r), auth))!.status, auth).toBe(401);
    expect((await post('check', { sub: 'user_1', sid: 'session_1' }, auth)).status, auth).toBe(401);
    expect((await post('revoke', { sid: 'session_1' }, auth)).status, auth).toBe(401);
  }
  // A client_id in the body must be the app that authenticated, not the other one.
  expect((await exchange({ ...fields(r), client_id: 'what-changed' }, asTrue()))!.status).toBe(400);
  expect(calls.filter((c) => c.path !== '/user_management/authenticate')).toEqual([]);
  // None of it spent the code.
  expect((await exchange({ ...fields(r), client_id: 'whats-true' }, asTrue()))!.status).toBe(200);
});

test('an app with no settings is an unknown client, and the other app still works', async () => {
  // Only what's true? set up.
  bothApps({ WHAT_CHANGED_ORIGIN: '', WHAT_CHANGED_SECRET: '' });
  expect((await get(asked().path, live)).status).toBe(400);
  expect((await post('check', { sub: 'user_1', sid: 'session_1' }, basic())).status).toBe(401);
  const r = await signedInRequest(fromTrue);
  expect((await exchange(fields(r), asTrue()))!.status).toBe(200);

  // Only what changed?, as in every test above: what's true? is just as unknown.
  vi.unstubAllEnvs();
  env();
  expect((await get(asked(fromTrue).path, live)).status).toBe(400);
  expect((await post('check', { sub: 'user_1', sid: 'session_1' }, asTrue())).status).toBe(401);
  expect((await get(asked().path, live)).status).toBe(302);
});

test("what's true? settings that cannot be used leave it off, say which variable, and every route is a 404 without what changed?", async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const unusable: [Record<string, string>, string][] = [
    [{ WHATS_TRUE_ORIGIN: 'http://true.krnl.studio' }, 'WHATS_TRUE_ORIGIN is not an https origin'],
    [{ WHATS_TRUE_ORIGIN: `${TRUE}/` }, 'WHATS_TRUE_ORIGIN is not an https origin'],
    [{ WHATS_TRUE_SECRET: 'x'.repeat(31) }, 'A secret in WHATS_TRUE_SECRET is shorter than 32 bytes'],
    [{ WHATS_TRUE_SECRET: `${T1},short` }, 'A secret in WHATS_TRUE_SECRET is shorter than 32 bytes'],
    [{ WHATS_TRUE_SECRET: '' }, ''],
  ];
  for (const [change, said] of unusable) {
    // With what changed? set up, what's true? alone is off.
    bothApps(change);
    expect((await get(asked(fromTrue).path, live)).status, JSON.stringify(change)).toBe(400);
    expect((await get(asked().path, live)).status, JSON.stringify(change)).toBe(302);
    // Without it, nothing is there.
    bothApps({ ...change, WHAT_CHANGED_ORIGIN: '' });
    for (const [method, path] of [
      ['GET', asked(fromTrue).path],
      ['GET', '/api/auth/sso/resume'],
      ['POST', '/api/auth/sso/token'],
      ['POST', '/api/auth/sso/check'],
      ['POST', '/api/auth/sso/revoke'],
    ]) {
      const res = await run(new Request(`${OS}${path}`, { method, headers: { authorization: asTrue(), ...live } }));
      expect(res.status, `${method} ${path} with ${JSON.stringify(change)}`).toBe(404);
    }
    if (said) expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(said);
  }
  const warnings = warn.mock.calls.map((c) => String(c[0])).join('\n');
  expect(warnings).toContain("so sign-in to what's true? is off");
  // The warning names the variable, never its value.
  expect(warnings).not.toContain(T1);
});

test("a flood from one app does not use up the other's allowance", async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  bothApps();
  const ips = Array.from({ length: 12 }, (_, i) => `192.0.2.${i + 50}`);
  let refused = 0;
  for (let i = 0; i < 130; i++) {
    const res = await post('revoke', { sid: `s${i}` }, basic(), ips[i % ips.length]);
    if (res.status === 429) refused++;
  }
  expect(refused).toBeGreaterThan(0);
  expect((await post('revoke', { sid: 'again' }, basic(), '192.0.2.250')).status).toBe(429);
  // what's true?'s own allowance for the same call is untouched.
  await handOver('again', 'whats-true');
  expect(await seen(await post('revoke', { sid: 'again' }, asTrue(), '192.0.2.251'))).toEqual({
    status: 200,
    body: { ok: true },
  });
});
