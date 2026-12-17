// The HTTP layer's own limits and checks: per-caller rpc limits, health, and correlation ids.
// Runs against its own schema in the local test database, named per run, so parallel runs (and the
// other suites) never see it reset under them.
import { exportJWK, generateKeyPair } from 'jose';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { ddl } from './engine/sql';
import { dropSchema } from './testing';

const DB = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const SCHEMA = `atlas_platform_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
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
  process.env.ATLAS_PUBLIC_URL = 'https://atlas.test';
  process.env.WORKOS_CLIENT_ID = 'client_test';
  handle = (await import('./handler')).handle;
});

afterAll(async () => {
  delete process.env.ATLAS_SCHEMA;
  const sql = postgres(DB, { max: 1, onnotice: () => {} });
  await dropSchema(sql, SCHEMA);
  await sql.end();
});

const rpc = (calls: unknown[], headers: Record<string, string> = {}) =>
  handle(
    new Request('https://atlas.test/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ calls }),
    }),
  );

test('/api/config says a browser signs in to connect dev mode, as a server core does', async () => {
  const res = await handle(new Request('https://atlas.test/api/config'));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ devmodeHandoff: 'sign-in' });
});

test('/api/rpc limits each caller, before running anything, and other callers are unaffected', async () => {
  process.env.ATLAS_RPC_LIMIT = '5';
  // The limit counts in one-minute windows of the wall clock (server/rpcLimit.ts). Pin Date, and only Date,
  // to the middle of a minute, so the count cannot start again between the two requests.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 0, 30));
  try {
    const from = (ip: string, n: number) =>
      handle(new Request('https://atlas.test/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ calls: Array.from({ length: n }, () => ({ kind: 'query', path: 'users:me', args: {} })) }) }), { remoteAddress: ip });
    expect((await from('203.0.113.7', 4)).status).toBe(200);
    const refused = await from('203.0.113.7', 2);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    const { results } = (await refused.json()) as { results: { status: string; code?: string }[] };
    expect(results).toEqual([expect.objectContaining({ status: 'error', code: 'rate_limited' }), expect.objectContaining({ code: 'rate_limited' })]);
    // Someone else is counted on their own.
    expect((await from('198.51.100.9', 5)).status).toBe(200);
  } finally {
    vi.useRealTimers();
    delete process.env.ATLAS_RPC_LIMIT;
  }
});

test('each request carries a correlation id into its response and its log lines', async () => {
  const given = await handle(new Request('https://atlas.test/api/health', { headers: { 'x-request-id': 'trace-abc12345' } }));
  expect(given.headers.get('x-request-id')).toBe('trace-abc12345');
  const made = await handle(new Request('https://atlas.test/api/health'));
  expect(made.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);

  const lines: string[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' ')));
  try {
    // A call the server cannot run is logged, under the request's id.
    const res = await rpc([{ kind: 'query', path: 'users:me', args: { unexpected: 1 } }], { 'x-request-id': 'trace-def67890' });
    expect(res.headers.get('x-request-id')).toBe('trace-def67890');
  } finally {
    spy.mockRestore();
  }
  expect(lines.some((l) => l.startsWith('[req trace-def67890]'))).toBe(true);
});

test('a missing /assets file is a 404 that is never cached, not the app shell', async () => {
  // The path vercel.json sends it to (/assets/:path* -> /api/handler?__path=missing-asset).
  const res = await handle(new Request('https://atlas.test/api/handler?__path=missing-asset'));
  expect(res.status).toBe(404);
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('content-type')).toMatch(/^text\/plain/);
  expect(await res.text()).toBe('Not found');
  const overlay = await handle(new Request('https://atlas.test/api/handler?__path=missing-asset', {
    headers: { 'x-request-id': 'overlay-missing-1' },
  }));
  expect(overlay.headers.get('x-request-id')).toBe('overlay-missing-1');
});

test('HEAD for a missing file is the same uncached 404, and HEAD anywhere else is refused (KOB-39)', async () => {
  // curl -I and link checkers ask with HEAD. Without an answer here Vercel said 405, and vercel.json's
  // year-long cache rule for /assets went on that.
  const missing = await handle(new Request('https://atlas.test/api/handler?__path=missing-asset', { method: 'HEAD' }));
  expect(missing.status).toBe(404);
  expect(missing.headers.get('cache-control')).toBe('no-store');
  expect(await missing.text()).toBe('');
  // Anything else could act on a GET, such as a sign-in link that is used up when it opens, so a link
  // scanner's HEAD must not reach it.
  for (const path of ['health', 'auth/callback?code=abc', 'oauth/authorize?client_id=x']) {
    const other = await handle(new Request(`https://atlas.test/api/handler?__path=${path}`, { method: 'HEAD' }));
    expect(other.status, path).toBe(405);
    expect(other.headers.get('cache-control'), path).toBe('no-store');
    expect(other.headers.get('allow'), path).toBe('GET, POST, PUT, DELETE, OPTIONS');
  }
});

test('/api/health?deep=1 needs the cron secret, and names each problem with the configuration', async () => {
  const keys = [
    'ATLAS_DEVMODE_KEYS', 'CRON_SECRET', 'WORKOS_API_KEY', 'SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY', 'VITE_SUPABASE_URL',
    'VITE_SUPABASE_PUBLISHABLE_KEY', 'ATLAS_REALTIME_JWT_SECRET', 'WHAT_CHANGED_ENCRYPTION_KEY', 'ATLAS_PUBLIC_URL',
  ];
  const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  const devmode = JSON.stringify({ keys: [{ ...(await exportJWK(privateKey)), kid: 'k1' }] });
  vi.stubGlobal('fetch', async () => new Response('home'));
  const deep = (secret?: string) =>
    handle(new Request('https://atlas.test/api/health?deep=1', secret ? { headers: { authorization: `Bearer ${secret}` } } : {}));
  try {
    for (const k of keys) delete process.env[k];
    process.env.CRON_SECRET = 'cron-test-secret';
    // Without the secret, or with the wrong one, nothing is said about the configuration.
    expect((await deep()).status).toBe(403);
    expect((await deep('wrong')).status).toBe(403);
    expect(await (await deep()).json()).toEqual({ error: 'forbidden' });
    // The plain check stays open and says nothing of it.
    expect(await (await handle(new Request('https://atlas.test/api/health'))).json()).toMatchObject({ ok: true, database: 'ok' });

    const missing = await deep('cron-test-secret');
    expect(missing.status).toBe(503);
    const body = (await missing.json()) as { ok: boolean; database: string; config: string[] };
    expect(body).toMatchObject({ ok: false, database: 'ok' });
    expect(body.config).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^ATLAS_DEVMODE_KEYS is not set, so the published key set is empty/),
        expect.stringMatching(/^WORKOS_API_KEY is not set/),
        expect.stringMatching(/^WHAT_CHANGED_ENCRYPTION_KEY is not set/),
      ]),
    );
    // No value from the environment is repeated.
    expect(JSON.stringify(body)).not.toContain('cron-test-secret');

    Object.assign(process.env, {
      ATLAS_DEVMODE_KEYS: devmode, WORKOS_API_KEY: 'sk', SUPABASE_URL: 'https://p.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'pk',
      VITE_SUPABASE_URL: 'https://p.supabase.co', VITE_SUPABASE_PUBLISHABLE_KEY: 'pk', ATLAS_REALTIME_JWT_SECRET: 'jwt',
      WHAT_CHANGED_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'), ATLAS_PUBLIC_URL: 'https://os.example.com',
    });
    const ready = await deep('cron-test-secret');
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ ok: true, database: 'ok', config: [] });

    // A what changed? service that is down fails it too.
    vi.stubGlobal('fetch', async () => new Response('down', { status: 503 }));
    const down = await deep('cron-test-secret');
    expect(down.status).toBe(503);
    expect(((await down.json()) as { config: string[] }).config).toEqual([expect.stringContaining('https://changes.krnl.studio answered 503')]);
  } finally {
    vi.unstubAllGlobals();
    for (const k of keys) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
  }
});

// Last in the file: it points the engine at a database that is not there.
test('/api/health checks the database, and says so when it cannot reach it', async () => {
  const ok = await handle(new Request('https://atlas.test/api/health/'));
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ ok: true, database: 'ok', commit: null });
  // The commit that is live can be read, in an outage too.
  process.env.VERCEL_GIT_COMMIT_SHA = '0123456789abcdef0123456789abcdef01234567';
  try {
    expect(await (await handle(new Request('https://atlas.test/api/health'))).json()).toMatchObject({ ok: true, commit: '0123456789abcdef0123456789abcdef01234567' });
  } finally {
    delete process.env.VERCEL_GIT_COMMIT_SHA;
  }
  const { configure } = await import('./engine/runtime');
  const nowhere = postgres('postgres://postgres:postgres@127.0.0.1:1/postgres', { max: 1, connect_timeout: 1, onnotice: () => {} });
  configure({ sql: nowhere, modules: {}, topicSecret: 'x', schema: SCHEMA });
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const down = await handle(new Request('https://atlas.test/api/health'));
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ ok: false, database: 'unreachable', commit: null });
  } finally {
    quiet.mockRestore();
    await nowhere.end();
  }
});
