// Our own sign-in (server/session.ts) against a fake WorkOS: what it sends, the cookies it sets, and
// what it refuses.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { handleSession, safeReturn } from '../server/session';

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

beforeEach(() => {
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
  ) as Promise<Response>;
const get = (path: string, headers: Record<string, string> = {}) =>
  handleSession(new Request(`${ORIGIN}${path}`, { headers })) as Promise<Response>;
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

test('writes from another site, or not as JSON, are refused before WorkOS hears of them', async () => {
  expect((await post('email', { email: 'asha@example.com' }, { origin: 'https://evil.example' })).status).toBe(403);
  expect((await post('token', {}, { 'content-type': 'text/plain' })).status).toBe(403);
  const noOrigin = await handleSession(
    new Request(`${ORIGIN}/api/auth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }),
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
});

test('without an API key sign-in says it is not set up, and other paths are left alone', async () => {
  vi.stubEnv('WORKOS_API_KEY', '');
  expect((await post('email', { email: 'asha@example.com' })).status).toBe(503);
  expect(await handleSession(new Request(`${ORIGIN}/api/rpc`, { method: 'POST' }))).toBeNull();
});

test('signing out revokes the WorkOS session and clears the cookie', async () => {
  const payload = Buffer.from(JSON.stringify({ sid: 'session_9' })).toString('base64url');
  const res = await post('signout', {}, { authorization: `Bearer x.${payload}.y` });
  expect(calls).toEqual([
    { path: '/user_management/sessions/revoke', body: { session_id: 'session_9' }, auth: 'Bearer sk_test_key' },
  ]);
  expect(cookies(res)[0]).toMatch(/^krnl_session=; .*Max-Age=0/);
});
