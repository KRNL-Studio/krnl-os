// The sign-in hand-off to what changed? and what's true? through the hub's real handler (server/handler.ts): the
// address a request arrives at on Vercel, the limits on the real engine, and the routes working together. The
// routes themselves are tested in tests/sso.test.ts.
import { createHash, randomBytes } from 'node:crypto';
import { jwtVerify } from 'jose';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { ddl } from './engine/sql';
import { dropSchema } from './testing';

const DB = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const SCHEMA = `atlas_sso_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const OS = 'https://os.test';
const CHANGES = 'https://changes.test';
const SECRET = randomBytes(32).toString('base64url');
const TRUE = 'https://true.test';
const TRUE_SECRET = randomBytes(32).toString('base64url');
let handle: typeof import('./handler').handle;

beforeAll(async () => {
  if (!/127\.0\.0\.1|localhost/.test(DB)) throw new Error('handler tests only run against a local database');
  const sql = postgres(DB, { max: 1, onnotice: () => {} });
  await sql.unsafe(ddl(SCHEMA));
  await sql.end();
  process.env.ATLAS_DATABASE_URL = DB;
  process.env.ATLAS_SCHEMA = SCHEMA;
  process.env.ATLAS_TOPIC_SECRET = 'handler-test-secret';
  process.env.ATLAS_REALTIME = 'off';
  handle = (await import('./handler')).handle;
});

afterAll(async () => {
  delete process.env.ATLAS_SCHEMA;
  const sql = postgres(DB, { max: 1, onnotice: () => {} });
  await dropSchema(sql, SCHEMA);
  await sql.end();
});

beforeEach(() => {
  vi.stubEnv('ATLAS_PUBLIC_URL', OS);
  vi.stubEnv('WORKOS_API_KEY', 'sk_test_key');
  vi.stubEnv('WORKOS_CLIENT_ID', 'client_main');
  vi.stubEnv('WHAT_CHANGED_ORIGIN', CHANGES);
  vi.stubEnv('WHAT_CHANGED_SECRET', SECRET);
  const token = `h.${Buffer.from(JSON.stringify({ sid: 'session_1' })).toString('base64url')}.s`;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const path = new URL(typeof input === 'string' || input instanceof URL ? input : input.url).pathname;
    if (path === '/user_management/authenticate')
      return Response.json({
        user: { id: 'user_1', email: 'asha@example.com', email_verified: true, first_name: 'Asha', last_name: null },
        access_token: token,
        refresh_token: 'refresh.2',
      });
    if (path === '/user_management/users/user_1/sessions')
      return Response.json({
        data: [{ id: 'session_1', status: 'active', ended_at: null }],
        list_metadata: { after: null },
      });
    return Response.json({});
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const callback = `${CHANGES}/api/auth/krnl/callback`;
const query = new URLSearchParams({
  client_id: 'what-changed',
  redirect_uri: callback,
  response_type: 'code',
  scope: 'openid email profile',
  code_challenge: challenge,
  code_challenge_method: 'S256',
  state: 'abc',
  nonce: 'xyz',
});
const basic = `Basic ${Buffer.from(`what-changed:${SECRET}`).toString('base64')}`;

test('a sign-in goes through the handler as it arrives on Vercel, and the code is good once', async () => {
  // Vercel rewrites /api/:path* to the one function, with the path in __path and the query kept.
  const arrived = await handle(
    new Request(`${OS}/api/handler?__path=auth%2Fsso%2Fauthorize&${query.toString()}`, {
      headers: { cookie: 'krnl_session=refresh.1' },
    }),
    {
      remoteAddress: '203.0.113.9',
    },
  );
  expect(arrived.status).toBe(302);
  expect(arrived.headers.get('referrer-policy')).toBe('no-referrer');
  const to = new URL(arrived.headers.get('location')!);
  expect(to.origin + to.pathname).toBe(callback);
  expect(to.searchParams.get('state')).toBe('abc');
  const code = to.searchParams.get('code')!;
  expect(arrived.headers.getSetCookie().some((c) => c.startsWith('krnl_session=refresh.2;'))).toBe(true);

  const exchange = () =>
    handle(
      new Request(`${OS}/api/handler?__path=auth%2Fsso%2Ftoken`, {
        method: 'POST',
        headers: { 'authorization': basic, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: callback,
          code_verifier: verifier,
        }),
      }),
      { remoteAddress: '203.0.113.10' },
    );
  const first = await exchange();
  expect(first.status).toBe(200);
  const { id_token } = (await first.json()) as { id_token: string };
  const { payload } = await jwtVerify(id_token, new TextEncoder().encode(SECRET), {
    issuer: OS,
    audience: 'what-changed',
  });
  expect(payload).toMatchObject({
    sub: 'user_1',
    sid: 'session_1',
    nonce: 'xyz',
    email: 'asha@example.com',
    email_verified: true,
  });
  expect((await exchange()).status).toBe(400);

  // And the other two calls, which need the same secret.
  const check = (auth: string) =>
    handle(
      new Request(`${OS}/api/auth/sso/check`, {
        method: 'POST',
        headers: { 'authorization': auth, 'content-type': 'application/json' },
        body: JSON.stringify({ sub: 'user_1', sid: 'session_1' }),
      }),
    );
  expect(await (await check(basic)).json()).toEqual({ active: true });
  expect((await check('Basic x')).status).toBe(401);
});

test('the limits count by the address the handler reports, not the one a request says it comes from', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const bad = (ip: string) =>
      handle(new Request(`${OS}/api/auth/sso/authorize?client_id=other`), { remoteAddress: ip });
    for (let i = 0; i < 60; i++) expect((await bad('198.51.100.1')).status).toBe(400);
    expect((await bad('198.51.100.1')).status).toBe(429);
    const spoofed = new Request(`${OS}/api/auth/sso/authorize?client_id=other`, {
      headers: { 'x-forwarded-for': '198.51.100.77', 'x-real-ip': '198.51.100.78' },
    });
    expect((await handle(spoofed, { remoteAddress: '198.51.100.1' })).status).toBe(429);
    expect((await bad('198.51.100.2')).status).toBe(400);
  } finally {
    vi.useRealTimers();
  }
});

test('with the pair unset, /api/auth/sso is not there, and the rest of /api/auth still is', async () => {
  vi.stubEnv('WHAT_CHANGED_SECRET', '');
  for (const path of ['authorize', 'resume', 'token', 'check', 'revoke']) {
    expect((await handle(new Request(`${OS}/api/auth/sso/${path}?${query.toString()}`))).status, path).toBe(404);
  }
  // The sign-in routes of session.ts answer as before (a GET that is no route there).
  const other = await handle(new Request(`${OS}/api/auth/nothing`));
  expect(other.status).toBe(404);
  expect(await other.json()).toEqual({ error: 'Not found' });
});

test("what's true? signs in through the handler with its own client, and a code is good only to the app it was made for", async () => {
  vi.stubEnv('WHATS_TRUE_ORIGIN', TRUE);
  vi.stubEnv('WHATS_TRUE_SECRET', TRUE_SECRET);
  const trueCallback = `${TRUE}/api/auth/krnl/callback`;
  const trueBasic = `Basic ${Buffer.from(`whats-true:${TRUE_SECRET}`).toString('base64')}`;
  const signIn = async () => {
    const asked = new URLSearchParams(query);
    asked.set('client_id', 'whats-true');
    asked.set('redirect_uri', trueCallback);
    const arrived = await handle(
      new Request(`${OS}/api/auth/sso/authorize?${asked.toString()}`, {
        headers: { cookie: 'krnl_session=refresh.1' },
      }),
      { remoteAddress: '203.0.113.20' },
    );
    expect(arrived.status).toBe(302);
    const to = new URL(arrived.headers.get('location')!);
    expect(to.origin + to.pathname).toBe(trueCallback);
    return to.searchParams.get('code')!;
  };
  const exchange = (code: string, auth: string) =>
    handle(
      new Request(`${OS}/api/auth/sso/token`, {
        method: 'POST',
        headers: { 'authorization': auth, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: trueCallback,
          code_verifier: verifier,
        }),
      }),
      { remoteAddress: '203.0.113.21' },
    );

  const first = await exchange(await signIn(), trueBasic);
  expect(first.status).toBe(200);
  const { id_token } = (await first.json()) as { id_token: string };
  const { payload } = await jwtVerify(id_token, new TextEncoder().encode(TRUE_SECRET), {
    issuer: OS,
    audience: 'whats-true',
  });
  expect(payload).toMatchObject({ sub: 'user_1', sid: 'session_1', nonce: 'xyz' });
  await expect(jwtVerify(id_token, new TextEncoder().encode(SECRET))).rejects.toThrow();

  // what changed?, with its own good secret, cannot trade what's true?'s code.
  expect((await exchange(await signIn(), basic)).status).toBe(400);

  // The client's own limit, on the real engine, is counted for what's true? by its id.
  const check = (auth: string) =>
    handle(
      new Request(`${OS}/api/auth/sso/check`, {
        method: 'POST',
        headers: { 'authorization': auth, 'content-type': 'application/json' },
        body: JSON.stringify({ sub: 'user_1', sid: 'session_1' }),
      }),
    );
  expect(await (await check(trueBasic)).json()).toEqual({ active: true });
  expect(await (await check(basic)).json()).toEqual({ active: true });
  expect((await check(`Basic ${Buffer.from(`whats-true:${SECRET}`).toString('base64')}`)).status).toBe(401);
});
