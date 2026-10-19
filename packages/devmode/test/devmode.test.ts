import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createDevmodeHandler, type DevmodeConfig, type TestAccount } from '../src/index.js';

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

const pass = (claims: Record<string, unknown> = {}, opts: { lifetime?: number; key?: CryptoKey | Uint8Array; alg?: string } = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ scope: 'devmode', site: SITE, ...claims })
    .setProtectedHeader({ alg: opts.alg ?? 'ES256' })
    .setIssuer(KRNL)
    .setAudience(ORIGIN)
    .setSubject('member_1')
    .setIssuedAt(now)
    .setExpirationTime(now + (opts.lifetime ?? 120))
    .sign(opts.key ?? privateKey);
};

const TEST_IDS = new Set(['test_new', 'test_admin']);

function setup(overrides: Partial<DevmodeConfig> = {}) {
  const signInAs = vi.fn(async (account: TestAccount) => [['set-cookie', `session=${account.id}; Path=/; HttpOnly`]] as [string, string][]);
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
    ['another origin', () => new SignJWT({ scope: 'devmode', site: SITE }).setProtectedHeader({ alg: 'ES256' }).setIssuer(KRNL).setAudience('https://evil.test').setSubject('m').setIssuedAt().setExpirationTime('2m').sign(privateKey)],
    ['another issuer', () => new SignJWT({ scope: 'devmode', site: SITE }).setProtectedHeader({ alg: 'ES256' }).setIssuer('https://evil.test').setAudience(ORIGIN).setSubject('m').setIssuedAt().setExpirationTime('2m').sign(privateKey)],
    ['expired', () => pass({}, { lifetime: -10 })],
    ['lives too long', () => pass({}, { lifetime: 3600 })],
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

it('a plain object is not a TestAccount', () => {
  const take = (_account: TestAccount) => {};
  // @ts-expect-error only the package confirms test accounts
  take({ id: 'real_user', identity: { id: 'real_user', label: 'x' } });
});
