// Our own sign-in (server/session.ts) against a fake WorkOS: what it sends, the cookies it sets, and
// what it refuses.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { internal } from '../convex/_generated/api';
import { emailKey, handleSession, safeReturn, waitText, type SignInGate } from '../server/session';
import { setup } from './setup';

const ORIGIN = 'https://os.krnl.studio';
const user = {
  id: 'user_1',
  email: 'asha@example.com',
  first_name: 'Asha',
  last_name: null,
  profile_picture_url: null,
};
let calls: { path: string; body: Record<string, unknown>; auth: string | null }[] = [];
let reply: (path: string, body: Record<string, unknown>) => Response;
const open: SignInGate = async () => ({ ok: true });
/** What counts a code request or attempt: open unless a test closes it. */
let gate: SignInGate = open;

beforeEach(() => {
  gate = open;
  vi.stubEnv('WORKOS_API_KEY', 'sk_test_key');
  vi.stubEnv('WORKOS_CLIENT_ID', 'client_main,client_old');
  vi.stubEnv('ATLAS_PUBLIC_URL', ORIGIN);
  calls = [];
  reply = (path) =>
    path === '/user_management/authenticate'
      ? Response.json({ user, access_token: 'access.1', refresh_token: 'refresh.2' })
      : Response.json({});
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ path: url.pathname, body, auth: new Headers(init?.headers).get('authorization') });
    return reply(url.pathname, body);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const post = (route: string, body: unknown, headers: Record<string, string> = {}) =>
  handleSession(
    new Request(`${ORIGIN}/api/auth/${route}`, {
      method: 'POST',
      headers: { 'origin': ORIGIN, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
    gate,
  ) as Promise<Response>;
const get = (path: string, headers: Record<string, string> = {}) =>
  handleSession(new Request(`${ORIGIN}${path}`, { headers }), gate) as Promise<Response>;
const cookies = (res: Response) => res.headers.getSetCookie();

test('an email code is sent through WorkOS with the API key', async () => {
  const res = await post('email', { email: ' Asha@Example.com ' });
  expect(res.status).toBe(200);
  expect(calls).toEqual([
    { path: '/user_management/magic_auth', body: { email: 'asha@example.com' }, auth: 'Bearer sk_test_key' },
  ]);
  expect((await post('email', { email: 'not an email' })).status).toBe(400);
});

test('a right code signs in: the refresh token goes in an HttpOnly cookie, the access token to the page', async () => {
  const res = await post('verify', { email: 'asha@example.com', code: '123 456' });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    user: { id: 'user_1', email: 'asha@example.com', firstName: 'Asha', lastName: null, profilePictureUrl: null },
    accessToken: 'access.1',
  });
  expect(calls[0].body).toMatchObject({
    client_id: 'client_main',
    client_secret: 'sk_test_key',
    grant_type: 'urn:workos:oauth:grant-type:magic-auth:code',
    email: 'asha@example.com',
    code: '123456',
  });
  const [set, hint] = cookies(res);
  expect(set).toMatch(/^krnl_session=refresh\.2; Path=\/api\/auth; Max-Age=\d+; HttpOnly; Secure; SameSite=Lax$/);
  // "/" reads this before any code loads, so it is readable and site-wide, and holds nothing secret.
  expect(hint).toMatch(/^krnl_signed_in=1; Path=\/; Max-Age=\d+; Secure; SameSite=Lax$/);
});

test('a wrong code says so in plain words and sets no cookie', async () => {
  reply = () => Response.json({ code: 'invalid_one_time_code', message: 'Invalid code' }, { status: 400 });
  const res = await post('verify', { email: 'asha@example.com', code: '000000' });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: 'That code did not work. Check it, or send a new one.' });
  expect(cookies(res)).toEqual([]);
});

/** What the browser is shown for a request: the status, the words and the cookies, nothing else. */
const seen = async (res: Response) => ({ status: res.status, body: await res.json(), cookies: cookies(res) });

test('an address with no account is told what a wrong code is told, whatever WorkOS calls the refusal', async () => {
  reply = () => Response.json({ code: 'invalid_one_time_code', message: 'Invalid code' }, { status: 400 });
  const wrong = await seen(await post('verify', { email: 'asha@example.com', code: '000000' }));
  expect(wrong).toEqual({ status: 400, body: { error: 'That code did not work. Check it, or send a new one.' }, cookies: [] });

  // The wording WorkOS gave for an unknown address on production, under the codes it might carry.
  for (const [code, status] of [['user_not_found', 400], ['entity_not_found', 404], ['not_a_code_we_know', 422], [undefined, 400]] as const) {
    reply = () => Response.json({ code, message: "User not found: 'nobody@example.com'." }, { status });
    const unknown = await seen(await post('verify', { email: 'nobody@example.com', code: '000000' }));
    expect(unknown, String(code)).toEqual(wrong);
  }
  // A body that is not JSON at all says the same.
  reply = () => new Response('Not found', { status: 404 });
  expect(await seen(await post('verify', { email: 'nobody@example.com', code: '000000' }))).toEqual(wrong);
});

test('what WorkOS says in its own words never reaches the client', async () => {
  const leaks = [
    { code: 'sso_required', message: "asha@example.com must sign in with SSO through Acme's identity provider." },
    { code: 'weird', error_description: 'The user asha@example.com is locked out.' },
    { error: 'invalid_client', message: 'Client secret sk_live_abc123 is wrong.' },
    { message: 'Something about user_01HX and asha@example.com' },
  ];
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  for (const leak of leaks) {
    reply = () => Response.json(leak, { status: 400 });
    const sent = await post('email', { email: 'asha@example.com' });
    expect(await seen(sent)).toEqual({ status: 400, body: { error: 'Sign-in failed. Try again.' }, cookies: [] });

    // On the sign-in by link from Google or GitHub the words travel in the address of the redirect.
    const cookie = 'krnl_oauth=s1.' + Buffer.from('/').toString('base64url');
    const back = await get('/api/auth/callback?code=c1&state=s1', { cookie });
    expect(decodeURIComponent(back.headers.get('location')!)).toBe('/signin?error=Sign-in failed. Try again.&return=/');
  }
  // The code is logged for the people running the server, and the message, which can hold an address, is not.
  const logged = JSON.stringify(warn.mock.calls);
  expect(logged).toContain('sso_required');
  expect(logged).not.toContain('asha@example.com');
  expect(logged).not.toContain('sk_live_abc123');
});

test('a WorkOS outage says so without WorkOS words, and not as a wrong code', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  reply = () => Response.json({ code: 'internal', message: "User not found: 'nobody@example.com'." }, { status: 500 });
  const res = await seen(await post('verify', { email: 'nobody@example.com', code: '000000' }));
  expect(res).toEqual({ status: 502, body: { error: 'Sign-in failed. Try again.' }, cookies: [] });
});

test.each([
  ['does not answer', (signal: AbortSignal) => new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))],
  [
    'stops part way through its answer',
    (signal: AbortSignal) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start: (c) => {
              c.enqueue(new TextEncoder().encode('{"user":'));
              signal.addEventListener('abort', () => c.error(signal.reason));
            },
          }),
        ),
      ),
  ],
])('a WorkOS that %s is given up after 15 seconds, as an outage', async (_name, answer) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const clock = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(clock.signal);
  vi.mocked(fetch).mockImplementation((_input, init) => answer(init!.signal!));
  const res = post('verify', { email: 'asha@example.com', code: '123456' });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  expect(timeout).toHaveBeenCalledWith(15_000);
  clock.abort(new DOMException('The operation timed out.', 'TimeoutError'));
  expect(await seen(await res)).toEqual({ status: 502, body: { error: 'Sign-in is unavailable right now. Try again in a minute.' }, cookies: [] });
});

test('writes from another site, or not as JSON, are refused before WorkOS hears of them', async () => {
  expect((await post('email', { email: 'asha@example.com' }, { origin: 'https://evil.example' })).status).toBe(403);
  expect((await post('token', {}, { 'content-type': 'text/plain' })).status).toBe(403);
  const noOrigin = await handleSession(
    new Request(`${ORIGIN}/api/auth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }),
    gate,
  );
  expect(noOrigin!.status).toBe(403);
  expect(calls).toEqual([]);
});

test('the cookie gives a fresh access token and a new refresh token; a refused one signs out', async () => {
  expect(await (await post('token', {})).json()).toEqual({ user: null });
  expect(calls).toEqual([]);
  const fresh = await post('token', {}, { cookie: 'other=1; krnl_session=refresh.1' });
  expect(calls[0].body).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'refresh.1' });
  expect(cookies(fresh)[0]).toMatch(/^krnl_session=refresh\.2;/);
  reply = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
  const ended = await post('token', {}, { cookie: 'krnl_session=refresh.2' });
  expect(await ended.json()).toEqual({ user: null });
  expect(cookies(ended)).toEqual([
    expect.stringMatching(/^krnl_session=; .*Max-Age=0/),
    expect.stringMatching(/^krnl_signed_in=; Path=\/; Max-Age=0/),
  ]);
});

test('WorkOS being down keeps the cookie, so nobody is signed out by an outage', async () => {
  reply = () => new Response('oops', { status: 503 });
  const res = await post('token', {}, { cookie: 'krnl_session=refresh.1' });
  expect(res.status).toBe(502);
  expect(cookies(res)).toEqual([]);
});

test('a session the old client kept in localStorage moves into the cookie', async () => {
  const res = await post('adopt', { refreshToken: 'legacy.1' });
  expect(calls[0].body).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'legacy.1' });
  expect(cookies(res)[0]).toMatch(/^krnl_session=refresh\.2;/);
});

test('Google and GitHub go straight to the provider with a one-time state, and only that state comes back in', async () => {
  const res = await get('/api/auth/start?provider=github&return=%2Fw%2Fws1%2Finbox');
  expect(res.status).toBe(302);
  const to = new URL(res.headers.get('location')!);
  expect(to.origin + to.pathname).toBe('https://api.workos.com/user_management/authorize');
  expect(Object.fromEntries(to.searchParams)).toMatchObject({
    client_id: 'client_main',
    provider: 'GitHubOAuth',
    redirect_uri: `${ORIGIN}/api/auth/callback`,
    response_type: 'code',
  });
  const stateCookie = cookies(res)[0].split(';')[0];
  const state = to.searchParams.get('state')!;
  expect(stateCookie.startsWith(`krnl_oauth=${state}.`)).toBe(true);

  const forged = await get(`/api/auth/callback?code=c1&state=other`, { cookie: stateCookie });
  expect(forged.headers.get('location')).toMatch(/^\/signin\?error=/);
  expect(calls).toEqual([]);

  const back = await get(`/api/auth/callback?code=c1&state=${state}`, { cookie: stateCookie });
  expect(back.status).toBe(302);
  expect(back.headers.get('location')).toBe('/w/ws1/inbox');
  expect(calls[0].body).toMatchObject({ grant_type: 'authorization_code', code: 'c1' });
  expect(cookies(back).some((c) => c.startsWith('krnl_session=refresh.2;'))).toBe(true);
  // Coming back to "/" from Google or GitHub boots the app, not the landing page.
  expect(cookies(back).some((c) => c.startsWith('krnl_signed_in=1; Path=/;'))).toBe(true);
  expect(cookies(back).some((c) => /^krnl_oauth=;.*Max-Age=0/.test(c))).toBe(true);
  expect((await get('/api/auth/start?provider=myspace')).status).toBe(400);
});

test('the return address stays on this site', () => {
  expect(safeReturn('/w/1/inbox?x=1')).toBe('/w/1/inbox?x=1');
  for (const bad of ['https://evil.example', '//evil.example', '/\\evil.example', '/api/auth/signout', null, ''])
    expect(safeReturn(bad)).toBe('/');
  // A browser drops tabs and line breaks and reads a backslash as a slash, so each of these leaves the site.
  for (const bad of ['/\t/evil.example', '/\n/evil.example', '/\r\n/evil.example', '/ /evil.example', '/\u0000/x'])
    expect(safeReturn(bad), JSON.stringify(bad)).toBe('/');
  // Read as a browser reads it, this is the sign-out route.
  expect(safeReturn('/w/../api/auth/signout')).toBe('/');
  expect(safeReturn('/w/1/doc#part')).toBe('/w/1/doc#part');
  // Dot segments go when the path is read, and must not leave `//` behind.
  for (const bad of ['/.//evil.example', '/w/..//evil.example', '/%2e//evil.example', '/w/%2e%2e//evil.example'])
    expect(safeReturn(bad), bad).toBe('/');
  // What comes out is itself a safe return address, unchanged when checked again.
  for (const raw of ['/w/1/inbox?x=1', '/w/./1/../2', '/.//evil.example', '/w/1/doc#part'])
    expect(safeReturn(safeReturn(raw))).toBe(safeReturn(raw));
});

test('a return address with a tab, line break, backslash or other space in it goes home', () => {
  // Each reached another site from the Location after a real Google sign-in: the browser drops the tab or line
  // break, or reads the backslash as a slash, and is left with //evil.example.
  for (const bad of ['/\t/evil.example', '/\n/evil.example', '/\r/evil.example', '/x/\\evil.example', '/\u3000/evil.example', ' /w/1', '/./api/auth/signout'])
    expect(safeReturn(bad), JSON.stringify(bad)).toBe('/');
  // Dot segments stay on this site in a Location, so a path with them is fine.
  expect(safeReturn('/w/1/../2?x=1#y')).toBe('/w/1/../2?x=1#y');
  // A Location header carries only bytes, so a character it cannot hold goes home instead of failing the sign-in.
  for (const odd of ['/w/\u2603', '/w/caf\u00e9', '/\u00a0/x']) expect(safeReturn(odd), JSON.stringify(odd)).toBe('/');
  expect(safeReturn('/w/caf%C3%A9')).toBe('/w/caf%C3%A9');
});

test('Google and GitHub can come back to the address that finishes a hand-off to another app, and to no other under /api/', async () => {
  const resume = '/api/auth/sso/resume';
  const started = await get(`/api/auth/start?provider=google&return=${encodeURIComponent(resume)}`);
  const stateCookie = cookies(started)[0].split(';')[0];
  const state = new URL(started.headers.get('location')!).searchParams.get('state')!;
  const back = await get(`/api/auth/callback?code=c1&state=${state}`, { cookie: stateCookie });
  expect(back.headers.get('location')).toBe(resume);
  // A sign-in that fails still remembers where it was going.
  const failed = await get('/api/auth/callback?error=access_denied', { cookie: stateCookie });
  expect(failed.headers.get('location')).toBe(`/signin?error=${encodeURIComponent('Sign-in was cancelled. Try again.')}&return=${encodeURIComponent(resume)}`);

  const other = await get(`/api/auth/start?provider=github&return=${encodeURIComponent('/api/auth/signout')}`);
  const otherCookie = cookies(other)[0].split(';')[0];
  const otherState = new URL(other.headers.get('location')!).searchParams.get('state')!;
  expect((await get(`/api/auth/callback?code=c1&state=${otherState}`, { cookie: otherCookie })).headers.get('location')).toBe('/');
});

test('without an API key sign-in says it is not set up, and other paths are left alone', async () => {
  vi.stubEnv('WORKOS_API_KEY', '');
  expect((await post('email', { email: 'asha@example.com' })).status).toBe(503);
  expect(await handleSession(new Request(`${ORIGIN}/api/rpc`, { method: 'POST' }), gate)).toBeNull();
});

/** An access token for client_main, signed with `key` (WorkOS's own unless another is given). */
async function accessToken(claims: Record<string, unknown>, key?: CryptoKey) {
  const { privateKey } = await workosKeys;
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'workos-1' })
    .setIssuer('https://api.workos.com/user_management/client_main')
    .setSubject('user_1')
    // Long expired, at a fixed time: sign-out reads who the token names, not whether it is still good.
    .setExpirationTime(1_700_000_000)
    .sign(key ?? privateKey);
}
const workosKeys = generateKeyPair('RS256', { extractable: true });
const revoked = () => calls.filter((c) => c.path === '/user_management/sessions/revoke');

async function servingKeys() {
  const jwk = { ...(await exportJWK((await workosKeys).publicKey)), kid: 'workos-1', alg: 'RS256', use: 'sig' };
  const before = reply;
  reply = (path, body) => (path === '/sso/jwks/client_main' ? Response.json({ keys: [jwk] }) : before(path, body));
}

test('signing out revokes the WorkOS session a signed token names, expired or not, and clears the cookie', async () => {
  await servingKeys();
  const res = await post('signout', {}, { authorization: `Bearer ${await accessToken({ sid: 'session_9' })}` });
  expect(revoked()).toEqual([
    { path: '/user_management/sessions/revoke', body: { session_id: 'session_9' }, auth: 'Bearer sk_test_key' },
  ]);
  expect(cookies(res)[0]).toMatch(/^krnl_session=; .*Max-Age=0/);
});

test('signing out with a token WorkOS did not sign only clears the cookie', async () => {
  await servingKeys();
  const unsigned = `x.${Buffer.from(JSON.stringify({ sid: 'session_9' })).toString('base64url')}.y`;
  const forged = await accessToken({ sid: 'session_9' }, (await generateKeyPair('RS256')).privateKey);
  const none = `${Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sid: 'session_9', iss: 'https://api.workos.com/user_management/client_main' })).toString('base64url')}.`;
  for (const token of [unsigned, forged, none]) {
    const res = await post('signout', {}, { authorization: `Bearer ${token}` });
    expect(res.status).toBe(200);
    expect(cookies(res)[0]).toMatch(/^krnl_session=; .*Max-Age=0/);
  }
  expect(revoked()).toEqual([]);
});

/* KOB-28: open sign-up. Every code sent costs an email and a WorkOS call, and every code tried is a guess,
   so both are counted (convex/signInLimits.ts) before WorkOS is asked anything. */

test('a refused code request or attempt answers 429 with when to try again, and WorkOS hears nothing', async () => {
  gate = async () => ({ ok: false, retryAfter: 12 * 60_000, scope: 'address' });
  const sent = await post('email', { email: 'asha@example.com' });
  expect(sent.status).toBe(429);
  expect(sent.headers.get('retry-after')).toBe('720');
  expect(await sent.json()).toEqual({ error: 'Too many codes have been requested for this address. Try again in 12 minutes.' });

  const tried = await post('verify', { email: 'asha@example.com', code: '123456' });
  expect(tried.status).toBe(429);
  expect(await tried.json()).toEqual({ error: 'Too many wrong codes. Send a new code, or try again in 12 minutes.' });
  expect(cookies(tried)).toEqual([]);

  gate = async () => ({ ok: false, retryAfter: 90_000, scope: 'client' });
  expect(await (await post('email', { email: 'asha@example.com' })).json()).toEqual({ error: 'Too many codes have been requested from this network. Try again in 2 minutes.' });
  expect(await (await post('verify', { email: 'asha@example.com', code: '123456' })).json()).toEqual({ error: 'Too many attempts from this network. Try again in 2 minutes.' });
  expect(calls).toEqual([]);
});

test('only well-formed requests are counted, and each is counted once, for the address as written in lower case', async () => {
  const counted: [string, string][] = [];
  gate = async (action, hash) => (counted.push([action, hash]), { ok: true });
  await post('email', { email: 'not an email' });
  await post('verify', { email: 'asha@example.com', code: '12' });
  expect(counted).toEqual([]);
  await post('email', { email: ' Asha@Example.com ' });
  await post('verify', { email: 'ASHA@example.com', code: '123456' });
  expect(counted).toEqual([
    ['send', emailKey('asha@example.com')],
    ['verify', emailKey('asha@example.com')],
  ]);
  // The limits see a hash, and a tag after + does not make a new address.
  expect(counted[0][1]).not.toContain('asha');
  expect(emailKey('asha+one@example.com')).toBe(emailKey('asha@example.com'));
  expect(emailKey('asha+two@example.com')).toBe(emailKey('asha@example.com'));
  expect(emailKey('other@example.com')).not.toBe(emailKey('asha@example.com'));
});

test('a limit that cannot be counted keeps sign-in closed rather than open', async () => {
  gate = async () => {
    throw new Error('database down');
  };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const res = await post('email', { email: 'asha@example.com' });
  expect(res.status).toBe(502);
  expect(calls).toEqual([]);
});

test('waits are said in whole seconds, minutes or hours, rounded up', () => {
  expect(waitText(400)).toBe('1 second');
  expect(waitText(45_000)).toBe('45 seconds');
  expect(waitText(61_000)).toBe('2 minutes');
  expect(waitText(12 * 60_000)).toBe('12 minutes');
  expect(waitText(59 * 60_000 + 1)).toBe('1 hour');
  expect(waitText(61 * 60_000)).toBe('2 hours');
});

/** The real limits on the real engine, behind the real sign-in routes. */
function limits() {
  const t = setup();
  const as = (ip: string): SignInGate => (action, emailHash) => t.withClient(ip).mutation(internal.signInLimits.take, { action, emailHash }) as ReturnType<SignInGate>;
  return { as };
}
const MINUTE = 60_000;
const send = (to: string) => post('email', { email: to });
const verify = (to: string, code = '123456') => post('verify', { email: to, code });
const wrongCode = (path: string) =>
  path === '/user_management/authenticate'
    ? Response.json({ code: 'invalid_one_time_code', message: 'Invalid code' }, { status: 400 })
    : Response.json({});
/** Time passes for the limits (and nothing else: timers keep running). */
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
/** How many tries get through before one is refused, and what the refusal said. */
async function until(go: () => Promise<Response>, max = 60) {
  for (let n = 0; n < max; n++) {
    const res = await go();
    if (res.status === 429) return { allowed: n, status: 429, body: await res.json(), retryAfter: res.headers.get('retry-after') };
  }
  throw new Error('never refused');
}

test('three codes in ten minutes and ten a day go to one address, however the client varies the spelling', async () => {
  const { as } = limits();
  vi.useFakeTimers({ toFake: ['Date'] });
  gate = as('203.0.113.1');
  for (let i = 0; i < 3; i++) expect((await send(`asha+${i}@example.com`)).status).toBe(200);
  const fourth = await send('asha@example.com');
  expect(fourth.status).toBe(429);
  expect(Number(fourth.headers.get('retry-after'))).toBeGreaterThan(100);
  expect(Number(fourth.headers.get('retry-after'))).toBeLessThanOrEqual(200);
  expect(((await fourth.json()) as { error: string }).error).toMatch(/^Too many codes have been requested for this address\. Try again in \d+ minutes\.$/);
  // Another address is not held up, and WorkOS was only asked three times for this one.
  expect((await send('priya@example.com')).status).toBe(200);
  expect(calls.filter((c) => c.path === '/user_management/magic_auth' && c.body.email !== 'priya@example.com')).toHaveLength(3);

  // Waiting ten minutes gives three more, to nine in all; the tenth is the last of the day.
  for (let round = 0; round < 3; round++) {
    later(11 * MINUTE);
    const sent = [];
    for (let i = 0; i < 3 && sent.length < (round === 2 ? 1 : 3); i++) sent.push((await send('asha@example.com')).status);
    expect(sent).toEqual(round === 2 ? [200] : [200, 200, 200]);
  }
  later(11 * MINUTE);
  const tenth = await send('asha@example.com');
  expect(tenth.status).toBe(429);
  expect(((await tenth.json()) as { error: string }).error).toMatch(/Try again in \d+ hours?\.$/);
  expect(Number(tenth.headers.get('retry-after'))).toBeGreaterThan(3600);
});

test('twenty codes an hour go from one client, and another client is not held up', async () => {
  const { as } = limits();
  gate = as('203.0.113.2');
  for (let i = 0; i < 20; i++) expect((await send(`person${i}@example.com`)).status).toBe(200);
  const refused = await send('person20@example.com');
  expect(refused.status).toBe(429);
  expect(((await refused.json()) as { error: string }).error).toMatch(/^Too many codes have been requested from this network\./);
  gate = as('203.0.113.3');
  expect((await send('person20@example.com')).status).toBe(200);
});

test('a code gets five tries, then stops working even if the next is right, until a new code is sent', async () => {
  const { as } = limits();
  reply = wrongCode;
  gate = as('203.0.113.4');
  expect((await send('asha@example.com')).status).toBe(200);
  for (let i = 0; i < 5; i++) expect((await verify('asha@example.com')).status).toBe(400);
  // The sixth is not even asked of WorkOS, whatever it is.
  const asked = calls.length;
  const sixth = await verify('asha@example.com', '654321');
  expect(sixth.status).toBe(429);
  expect(((await sixth.json()) as { error: string }).error).toMatch(/^Too many wrong codes\. Send a new code, or try again in \d+ minutes\.$/);
  expect(calls).toHaveLength(asked);
  // Not even a quarter of an hour of the code's ten minutes brings a try back.
  vi.useFakeTimers({ toFake: ['Date'] });
  later(10 * MINUTE);
  expect((await verify('asha@example.com')).status).toBe(429);
  // A new code starts with five tries of its own, and the right one signs in.
  expect((await send('asha@example.com')).status).toBe(200);
  reply = (path) => (path === '/user_management/authenticate' ? Response.json({ user, access_token: 'a', refresh_token: 'r' }) : Response.json({}));
  expect((await verify('asha@example.com')).status).toBe(200);
});

test('thirty attempts in a quarter of an hour from one client, whichever addresses they try', async () => {
  const { as } = limits();
  reply = wrongCode;
  gate = as('203.0.113.5');
  for (let i = 0; i < 30; i++) expect((await verify(`person${i}@example.com`)).status).toBe(400);
  const refused = await verify('person30@example.com');
  expect(refused.status).toBe(429);
  expect(((await refused.json()) as { error: string }).error).toMatch(/^Too many attempts from this network\. Try again in \d+ (seconds?|minutes?)\.$/);
  // Another client is not held up, and sending is counted apart from trying.
  gate = as('203.0.113.6');
  expect((await verify('person30@example.com')).status).toBe(400);
  gate = as('203.0.113.5');
  expect((await send('person30@example.com')).status).toBe(200);
});

test('a refusal costs the person nothing, so a refused client cannot lock out whoever owns an address', async () => {
  const { as } = limits();
  gate = as('203.0.113.7');
  for (let i = 0; i < 20; i++) await send(`filler${i}@example.com`);
  // The client is out. Every try at Priya's address is refused, and none of them is charged to her.
  for (let i = 0; i < 10; i++) expect((await send('priya@example.com')).status).toBe(429);
  gate = as('203.0.113.8');
  for (let i = 0; i < 3; i++) expect((await send('priya@example.com')).status).toBe(200);
  expect((await send('priya@example.com')).status).toBe(429);
  // And an address that is out does not use up the allowance of the client that asked.
  gate = as('203.0.113.9');
  for (let i = 0; i < 10; i++) expect((await send('priya@example.com')).status).toBe(429);
  for (let i = 0; i < 20; i++) expect((await send(`other${i}@example.com`)).status).toBe(200);
});

test('a refusal says the same thing whether or not the address has an account', async () => {
  const { as } = limits();
  // WorkOS would answer differently for a known and an unknown address; the count comes first and does not look.
  const known = 'asha@example.com';
  const unknown = 'nobody-here@example.com';
  reply = (_path, body) =>
    body.email === known
      ? Response.json({ code: 'invalid_one_time_code', message: 'Invalid code' }, { status: 400 })
      : Response.json({ code: 'user_not_found', message: 'No such user' }, { status: 404 });
  gate = as('203.0.113.10');
  const a = await until(() => verify(known));
  gate = as('203.0.113.11');
  const b = await until(() => verify(unknown));
  expect(b).toEqual(a);
  expect(a.allowed).toBe(5);

  reply = () => Response.json({});
  gate = as('203.0.113.12');
  const c = await until(() => send(known));
  gate = as('203.0.113.13');
  const d = await until(() => send(unknown));
  expect(d).toEqual(c);
  expect(c.allowed).toBe(3);
});
