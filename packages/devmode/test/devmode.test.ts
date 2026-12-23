import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createDevmodeHandler, memoryReplayStore, MEMORY_REPLAY_LIMIT, type DevmodeConfig, type Pass, type ReplayStore, type TestAccount } from '../src/index.js';

const ORIGIN = 'https://app.example.test';
const KRNL = 'https://os.krnl.test';
const SITE = 'site_1';

let privateKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256', { extractable: true });
  privateKey = pair.privateKey;
  publicJwk = await exportJWK(pair.publicKey);
});

const pass = (claims: Record<string, unknown> = {}, opts: { lifetime?: number; key?: CryptoKey | Uint8Array; alg?: string; audience?: string | string[]; jti?: string | null; signedIn?: number } = {}) => {
  const now = Math.floor(Date.now() / 1000) + (opts.signedIn ?? 0);
  const jwt = new SignJWT({ scope: 'devmode', site: SITE, ...claims })
    .setProtectedHeader({ alg: opts.alg ?? 'ES256' })
    .setIssuer(KRNL)
    .setAudience(opts.audience ?? ORIGIN)
    .setSubject('member_1')
    .setIssuedAt(now)
    .setExpirationTime(now + (opts.lifetime ?? 120));
  // KRNL OS gives every pass its own id.
  if (opts.jti !== null) jwt.setJti(opts.jti ?? randomUUID());
  return jwt.sign(opts.key ?? privateKey);
};

const TEST_IDS = new Set(['test_new', 'test_admin']);

function setup(overrides: Partial<DevmodeConfig> = {}) {
  const signInAs = vi.fn(async (account: TestAccount, _request?: Request, _pass?: Pass) => [['set-cookie', `session=${account.id}; Path=/; HttpOnly`]] as [string, string][]);
  const run = vi.fn(async (_account: TestAccount) => {});
  const handler = createDevmodeHandler({
    origin: ORIGIN,
    site: SITE,
    krnl: { issuer: KRNL, key: publicJwk },
    identities: [
      { id: 'test_new', label: 'New user' },
      { id: 'test_admin', label: 'Admin' },
      { id: 'real_user', label: 'Mislabelled real user' },
    ],
    isTestAccount: (id) => TEST_IDS.has(id),
    signInAs,
    scenarios: [{ id: 'reset', label: 'Reset to scratch', run }],
    ...overrides,
  });
  return { handler, signInAs, run };
}

const req = async (path: string, init: { token?: string | null; method?: string; body?: unknown; origin?: string } = {}) => {
  const headers = new Headers();
  const token = init.token === undefined ? await pass() : init.token;
  if (token) headers.set('authorization', `Bearer ${token}`);
  if (init.method === 'POST') headers.set('origin', init.origin ?? ORIGIN);
  return new Request(`${ORIGIN}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body),
  });
};

describe('without a valid pass, dev mode does not exist', () => {
  const cases: [string, () => Promise<string | null>][] = [
    ['no pass', async () => null],
    ['garbage', async () => 'not.a.jwt'],
    ['another site', () => pass({ site: 'site_2' })],
    ['another scope', () => pass({ scope: 'admin' })],
    ['another origin', () => pass({}, { audience: 'https://evil.test' })],
    ['an origin with a path', () => pass({}, { audience: `${ORIGIN}/` })],
    ['two origins, one of them this app', () => pass({}, { audience: [ORIGIN, 'https://evil.test'] })],
    ['another issuer', () => new SignJWT({ scope: 'devmode', site: SITE }).setProtectedHeader({ alg: 'ES256' }).setIssuer('https://evil.test').setAudience(ORIGIN).setSubject('m').setJti(randomUUID()).setIssuedAt().setExpirationTime('2m').sign(privateKey)],
    ['no id (jti)', () => pass({}, { jti: null })],
    ['an empty id', () => pass({}, { jti: '' })],
    ['an id too long to be one', () => pass({}, { jti: 'x'.repeat(201) })],
    ['expired', () => pass({}, { lifetime: -10 })],
    ['lives too long', () => pass({}, { lifetime: 3600 })],
    ['signed a day from now, so good for a day', () => pass({}, { signedIn: 86_400 })],
    ['signed with a shared secret', () => pass({}, { key: new TextEncoder().encode('x'.repeat(32)), alg: 'HS256' })],
    ['signed by another key', async () => pass({}, { key: (await generateKeyPair('ES256')).privateKey })],
  ];

  it.each(cases)('%s gets the same 404', async (_name, token) => {
    const { handler, signInAs } = setup();
    for (const [path, method] of [['/krnl-devmode', 'GET'], ['/krnl-devmode/sign-in', 'POST'], ['/krnl-devmode/nope', 'GET']] as const) {
      const res = await handler(await req(path, { token: await token(), method, body: method === 'POST' ? { identity: 'test_new' } : undefined }));
      expect(res.status).toBe(404);
      expect(await res.text()).toBe('Not found');
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    expect(signInAs).not.toHaveBeenCalled();
  });

  it('answers 404 outside its base path even with a pass', async () => {
    const { handler } = setup();
    expect((await handler(await req('/admin'))).status).toBe(404);
    expect((await handler(await req('/krnl-devmodex'))).status).toBe(404);
  });
});

describe('with a valid pass', () => {
  it('lists identities and scenarios without leaking functions', async () => {
    const { handler } = setup();
    const res = await handler(await req('/krnl-devmode/'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      site: SITE,
      identities: [
        { id: 'test_new', label: 'New user' },
        { id: 'test_admin', label: 'Admin' },
        { id: 'real_user', label: 'Mislabelled real user' },
      ],
      scenarios: [{ id: 'reset', label: 'Reset to scratch' }],
      access: null,
    });
  });

  it('takes a pass from a KRNL OS whose clock is up to a minute ahead, and no further', async () => {
    // The clock is pinned, so signing and checking read the same time and the edge is exact.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
    try {
      const { handler } = setup();
      const ahead = async (seconds: number) => (await handler(await req('/krnl-devmode/', { token: await pass({}, { signedIn: seconds }) }))).status;
      expect(await ahead(60)).toBe(200);
      expect(await ahead(61)).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it('signs in as a test account and passes the app cookie through', async () => {
    const { handler, signInAs } = setup();
    const res = await handler(await req('/krnl-devmode/sign-in', { method: 'POST', body: { identity: 'test_new' } }));
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBe('session=test_new; Path=/; HttpOnly');
    expect(signInAs.mock.calls[0]![0].id).toBe('test_new');
  });

  it('refuses an identity the guard does not confirm, whatever its label says', async () => {
    const { handler, signInAs, run } = setup();
    const signIn = await handler(await req('/krnl-devmode/sign-in', { method: 'POST', body: { identity: 'real_user' } }));
    expect(signIn.status).toBe(403);
    const scenario = await handler(await req('/krnl-devmode/scenario', { method: 'POST', body: { scenario: 'reset', identity: 'real_user' } }));
    expect(scenario.status).toBe(403);
    expect(signInAs).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('asks the guard every time, so a revoked test flag takes effect at once', async () => {
    const ids = new Set(['test_new']);
    const { handler } = setup({ isTestAccount: (id) => ids.has(id) });
    expect((await handler(await req('/krnl-devmode/sign-in', { method: 'POST', body: { identity: 'test_new' } }))).status).toBe(200);
    ids.delete('test_new');
    expect((await handler(await req('/krnl-devmode/sign-in', { method: 'POST', body: { identity: 'test_new' } }))).status).toBe(403);
  });

  it('refuses POSTs from another origin', async () => {
    const { handler, signInAs } = setup();
    const res = await handler(await req('/krnl-devmode/sign-in', { method: 'POST', body: { identity: 'test_new' }, origin: 'https://evil.test' }));
    expect(res.status).toBe(403);
    expect(signInAs).not.toHaveBeenCalled();
  });

  it('runs a scenario on a confirmed test account', async () => {
    const { handler, run } = setup();
    const res = await handler(await req('/krnl-devmode/scenario', { method: 'POST', body: { scenario: 'reset', identity: 'test_admin' } }));
    expect(res.status).toBe(200);
    expect(run.mock.calls[0]![0].identity.label).toBe('Admin');
  });

  it('rejects unknown names and bad bodies', async () => {
    const { handler } = setup();
    expect((await handler(await req('/krnl-devmode/sign-in', { method: 'POST', body: { identity: 'nobody' } }))).status).toBe(400);
    expect((await handler(await req('/krnl-devmode/scenario', { method: 'POST', body: { scenario: 'nope', identity: 'test_new' } }))).status).toBe(400);
    expect((await handler(await req('/krnl-devmode/sign-in', { method: 'POST', body: 'not json' }))).status).toBe(400);
    expect((await handler(await req('/krnl-devmode/sign-in', { method: 'POST', body: [1] }))).status).toBe(400);
  });
});

describe('check access', () => {
  // A tiny app: /admin is for admins only, but its bug lets every signed-in user in.
  const app: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const cookie = new Headers(init?.headers).get('cookie') ?? '';
    const user = cookie.match(/session=(\w+)/)?.[1];
    if (url.pathname === '/') return new Response('home');
    if (!user) return new Response(null, { status: 302, headers: { location: '/login' } });
    if (url.pathname === '/app') return new Response('app');
    if (url.pathname === '/admin') return new Response('admin');
    return new Response('boom', { status: 500 });
  };

  const access: DevmodeConfig['access'] = {
    pages: ['/', '/app', '/admin', '/broken'],
    expect: (identity, page) => (page === '/' || (identity && page === '/app') || (identity?.id === 'test_admin' && page !== '/broken') ? 'allow' : 'deny'),
    sessionFor: (account) => ({ cookie: `session=${account.id}` }),
  };

  it('finds the page a new user should not reach', async () => {
    const { handler } = setup({
      identities: [
        { id: 'test_new', label: 'New user' },
        { id: 'test_admin', label: 'Admin' },
      ],
      access,
      fetch: app,
    });
    const res = await handler(await req('/krnl-devmode/check-access', { method: 'POST' }));
    expect(res.status).toBe(200);
    const report = (await res.json()) as { results: unknown[]; mismatches: { identity: string | null; page: string; actual: string; status: number }[] };
    expect(report.results).toHaveLength(12);
    expect(report.mismatches.map((m) => [m.identity, m.page, m.actual])).toEqual([
      ['test_new', '/admin', 'allow'],
      ['test_new', '/broken', 'error'],
      ['test_admin', '/broken', 'error'],
    ]);
  });

  it('will not run if any identity is not a test account', async () => {
    const { handler } = setup({ access, fetch: app });
    expect((await handler(await req('/krnl-devmode/check-access', { method: 'POST' }))).status).toBe(403);
  });
});

describe('more than one origin', () => {
  const STAGING = 'https://staging.example.test';
  const both = { origin: [ORIGIN, STAGING] };

  it('takes a pass for any listed origin, each matched exactly', async () => {
    const { handler } = setup(both);
    for (const origin of [ORIGIN, STAGING]) {
      const res = await handler(await req('/krnl-devmode', { token: await pass({}, { audience: origin }) }));
      expect(res.status, origin).toBe(200);
    }
    for (const audience of ['https://evil.test', `${STAGING}:8443`, 'http://staging.example.test', 'https://example.test']) {
      const res = await handler(await req('/krnl-devmode', { token: await pass({}, { audience }) }));
      expect(res.status, audience).toBe(404);
    }
  });

  it('answers a change only from the origin its pass names', async () => {
    const { handler, signInAs } = setup(both);
    const forStaging = () => pass({}, { audience: STAGING });
    // The pass is for staging, the page it came from is the app's production origin: refused.
    const wrong = await handler(await req('/krnl-devmode/sign-in', { token: await forStaging(), method: 'POST', origin: ORIGIN, body: { identity: 'test_new' } }));
    expect(wrong.status).toBe(403);
    expect(signInAs).not.toHaveBeenCalled();
    const right = await handler(await req('/krnl-devmode/sign-in', { token: await forStaging(), method: 'POST', origin: STAGING, body: { identity: 'test_new' } }));
    expect(right.status).toBe(200);
    expect(signInAs.mock.calls[0]![2]).toMatchObject({ origin: STAGING, site: SITE, member: 'member_1' });
  });

  it('checks access on the origin the pass names', async () => {
    const asked: string[] = [];
    const { handler } = setup({
      ...both,
      identities: [{ id: 'test_new', label: 'New user' }],
      access: { pages: ['/'], expect: () => 'allow', sessionFor: () => ({}) },
      fetch: async (input) => {
        asked.push(String(input));
        return new Response('ok');
      },
    });
    await handler(await req('/krnl-devmode/check-access', { token: await pass({}, { audience: STAGING }), method: 'POST', origin: STAGING }));
    expect(new Set(asked)).toEqual(new Set([`${STAGING}/`]));
  });

  it('writes an origin as the browser sends it, and refuses a list with none', async () => {
    // A trailing slash, a path or capitals in the host: each is the origin the browser sends, written once.
    const { handler, signInAs } = setup({ origin: [`${ORIGIN}/`, `${ORIGIN}/some/page`, 'https://APP.example.test'] });
    expect((await handler(await req('/krnl-devmode'))).status).toBe(200);
    expect((await handler(await req('/krnl-devmode/sign-in', { method: 'POST', origin: ORIGIN, body: { identity: 'test_new' } }))).status).toBe(200);
    expect(signInAs).toHaveBeenCalledTimes(1);
    expect(() => setup({ origin: [] })).toThrow(/at least one origin/);
    expect(() => setup({ origin: ['not a url'] })).toThrow();
  });
});

describe('each pass is accepted once', () => {
  it('refuses a pass the second time, and takes a new one', async () => {
    const { handler } = setup();
    const token = await pass();
    expect((await handler(await req('/krnl-devmode', { token }))).status).toBe(200);
    const again = await handler(await req('/krnl-devmode', { token }));
    expect(again.status).toBe(404);
    expect(await again.text()).toBe('Not found');
    expect((await handler(await req('/krnl-devmode', { token: await pass() }))).status).toBe(200);
  });

  it('uses up a pass that was refused for the origin it came from', async () => {
    // The pass is checked and remembered before anything else, so a refusal is a use.
    const { handler, signInAs } = setup();
    const token = await pass();
    const body = { identity: 'test_new' };
    expect((await handler(await req('/krnl-devmode/sign-in', { token, method: 'POST', origin: 'https://evil.test', body }))).status).toBe(403);
    expect((await handler(await req('/krnl-devmode/sign-in', { token, method: 'POST', body }))).status).toBe(404);
    expect(signInAs).not.toHaveBeenCalled();
  });

  it('refuses a pass used once for something else, too', async () => {
    const { handler, signInAs } = setup();
    const token = await pass();
    expect((await handler(await req('/krnl-devmode/sign-in', { token, method: 'POST', body: { identity: 'test_new' } }))).status).toBe(200);
    expect((await handler(await req('/krnl-devmode/sign-in', { token, method: 'POST', body: { identity: 'test_new' } }))).status).toBe(404);
    expect(signInAs).toHaveBeenCalledTimes(1);
  });

  it('lets only one of two requests with the same pass in, even at the same moment', async () => {
    const { handler } = setup();
    const token = await pass();
    const answers = await Promise.all([handler(await req('/krnl-devmode', { token })), handler(await req('/krnl-devmode', { token }))]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 404]);
  });

  it('does not remember a pass it refused for another reason', async () => {
    const seen = vi.fn(async () => false);
    const { handler } = setup({ replay: { seen } });
    await handler(await req('/krnl-devmode', { token: await pass({ site: 'site_2' }) }));
    await handler(await req('/krnl-devmode', { token: await pass({}, { audience: 'https://evil.test' }) }));
    await handler(await req('/krnl-devmode', { token: null }));
    expect(seen).not.toHaveBeenCalled();
  });

  it('asks a shared store for the pass id, until the pass expires', async () => {
    const mine = new Set<string>();
    const store: ReplayStore = { seen: vi.fn(async (jti) => (mine.has(jti) ? true : (mine.add(jti), false))) };
    // Two handlers, as on two serverless instances: one store between them.
    const [a, b] = [setup({ replay: store }).handler, setup({ replay: store }).handler];
    const token = await pass({}, { jti: 'pass-1', lifetime: 120 });
    expect((await a(await req('/krnl-devmode', { token }))).status).toBe(200);
    expect((await b(await req('/krnl-devmode', { token }))).status).toBe(404);
    const [jti, expiresAt] = (store.seen as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(jti).toBe('pass-1');
    expect(expiresAt).toBeInstanceOf(Date);
    expect(expiresAt.getTime() - Date.now()).toBeGreaterThan(110_000);
    expect(expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(120_000);
  });

  it('fails the request, never open, when the shared store fails', async () => {
    const { handler } = setup({ replay: { seen: async () => Promise.reject(new Error('redis is down')) } });
    await expect(handler(await req('/krnl-devmode'))).rejects.toThrow('redis is down');
  });

  describe('the default store', () => {
    it('remembers a pass until it expires, then lets the id go', async () => {
      let now = 1_000_000;
      const store = memoryReplayStore({ now: () => now });
      const until = new Date(now + 120_000);
      expect(await store.seen('a', until)).toBe(false);
      expect(await store.seen('a', until)).toBe(true);
      now += 119_999;
      expect(await store.seen('a', until)).toBe(true);
      now += 2;
      expect(await store.seen('a', new Date(now + 120_000))).toBe(false);
    });

    it('holds a bounded number of passes, and refuses the next when they are all still good', async () => {
      expect(MEMORY_REPLAY_LIMIT).toBe(10_000);
      let now = 1_000_000;
      const store = memoryReplayStore({ max: 3, now: () => now });
      const until = () => new Date(now + 60_000);
      for (const id of ['a', 'b', 'c']) expect(await store.seen(id, until())).toBe(false);
      // Full of good passes: a new one is refused, and the old ones are not forgotten to make room.
      expect(await store.seen('d', until())).toBe(true);
      expect(await store.seen('a', until())).toBe(true);
      // Once they expire, there is room again.
      now += 61_000;
      expect(await store.seen('d', until())).toBe(false);
    });

    it('never grows past its bound, however many passes expire and arrive', async () => {
      let now = 1_000_000;
      const store = memoryReplayStore({ max: 50, now: () => now });
      let accepted = 0;
      for (let i = 0; i < 2000; i++) {
        now += 1000;
        if (!(await store.seen(`p${i}`, new Date(now + 5000)))) accepted++;
      }
      // Each lives five seconds, one arrives a second: all are accepted, and room is made as they expire.
      expect(accepted).toBe(2000);
    });
  });
});

describe('check access, the way it asks', () => {
  const identities = [
    { id: 'test_new', label: 'New user' },
    { id: 'test_admin', label: 'Admin' },
  ];
  const base = (extra: Partial<NonNullable<DevmodeConfig['access']>> = {}) => ({
    pages: ['/', '/app', '/admin'],
    expect: () => 'allow' as const,
    sessionFor: () => ({}),
    ...extra,
  });

  it('asks for each account\'s session once, and uses it for every page', async () => {
    const sessionFor = vi.fn((account: TestAccount) => ({ cookie: `session=${account.id}` }));
    const cookies: string[] = [];
    const { handler } = setup({
      identities,
      access: base({ sessionFor }),
      fetch: async (_input, init) => {
        cookies.push(new Headers(init?.headers).get('cookie') ?? '');
        return new Response('ok');
      },
    });
    const res = await handler(await req('/krnl-devmode/check-access', { method: 'POST' }));
    expect(res.status).toBe(200);
    expect(sessionFor).toHaveBeenCalledTimes(2);
    expect(sessionFor.mock.calls.map((c) => c[0].id).sort()).toEqual(['test_admin', 'test_new']);
    // Three pages for each of three people (signed out, and the two accounts).
    expect(cookies.filter((c) => c === 'session=test_new')).toHaveLength(3);
    expect(cookies.filter((c) => c === 'session=test_admin')).toHaveLength(3);
    expect(cookies.filter((c) => c === '')).toHaveLength(3);
  });

  it('asks for the sessions one at a time, since each may sign in', async () => {
    let asking = 0;
    let most = 0;
    const sessionFor = vi.fn(async (account: TestAccount) => {
      most = Math.max(most, ++asking);
      await new Promise((resolve) => setTimeout(resolve, 5));
      asking--;
      return { cookie: `session=${account.id}` };
    });
    const { handler } = setup({ identities, access: base({ sessionFor }), fetch: async () => new Response('ok') });
    expect((await handler(await req('/krnl-devmode/check-access', { method: 'POST' }))).status).toBe(200);
    expect(sessionFor).toHaveBeenCalledTimes(2);
    expect(most).toBe(1);
  });

  it('reads only the status and Location, and never touches the body', async () => {
    const touched: string[] = [];
    const { handler } = setup({
      identities,
      access: base(),
      fetch: async () => {
        // No high-water mark: the stream is only pulled when something reads it.
        const body = new ReadableStream({ cancel: () => void touched.push('cancel'), pull: () => void touched.push('read') }, { highWaterMark: 0 });
        return new Response(body, { status: 302, headers: { location: '/login' } });
      },
    });
    const report = (await (await handler(await req('/krnl-devmode/check-access', { method: 'POST' }))).json()) as { results: { status: number; location?: string }[] };
    expect(report.results.every((r) => r.status === 302 && r.location === '/login')).toBe(true);
    expect(touched.includes('read')).toBe(false);
  });

  it('asks with redirect: manual and a signal, and aborts the request once the headers are in', async () => {
    const calls: { redirect?: string; aborted: () => boolean }[] = [];
    const { handler } = setup({
      identities: identities.slice(0, 1),
      access: base({ pages: ['/'] }),
      fetch: async (_input, init) => {
        calls.push({ redirect: init?.redirect, aborted: () => init?.signal?.aborted ?? false });
        expect(init?.signal?.aborted).toBe(false);
        return new Response('ok');
      },
    });
    await handler(await req('/krnl-devmode/check-access', { method: 'POST' }));
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.redirect === 'manual' && c.aborted())).toBe(true);
  });

  it('works against a real server: redirects are not followed, and nothing is left hanging', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => void unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    const hits: string[] = [];
    const server = createServer((request, response) => {
      hits.push(`${request.url} ${request.headers.cookie ?? ''}`);
      if (request.url === '/admin') return response.writeHead(302, { location: '/login' }).end();
      // A body that never ends: reading or waiting for it would hang.
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write('start');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const { handler } = setup({
        origin,
        identities: identities.slice(0, 1),
        access: base({ pages: ['/', '/admin'], expect: (_who, page) => (page === '/admin' ? 'deny' : 'allow'), sessionFor: () => ({ cookie: 'session=test_new' }) }),
      });
      const token = await pass({}, { audience: origin });
      const res = await Promise.race([
        handler(await req('/krnl-devmode/check-access', { token, method: 'POST', origin })),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the access check hung')), 8000)),
      ]);
      const report = (await res.json()) as { mismatches: unknown[]; results: { page: string; status: number; location?: string }[] };
      expect(report.mismatches).toEqual([]);
      expect(report.results.filter((r) => r.page === '/admin').map((r) => [r.status, r.location])).toEqual([[302, '/login'], [302, '/login']]);
      expect(hits).not.toContain('/login ');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

it('a plain object is not a TestAccount', () => {
  const take = (_account: TestAccount) => {};
  // @ts-expect-error only the package confirms test accounts
  take({ id: 'real_user', identity: { id: 'real_user', label: 'x' } });
});
