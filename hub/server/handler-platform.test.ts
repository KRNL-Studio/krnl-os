// The HTTP layer's own limits and checks: per-caller rpc limits, health, and correlation ids.
// Runs against its own schema in the local test database, named per run, so parallel runs (and the
// other suites) never see it reset under them.
import postgres from 'postgres';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { ddl } from './engine/sql';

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
  await sql.unsafe(`drop schema if exists ${SCHEMA} cascade`);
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

test('/api/rpc limits each caller, before running anything, and other callers are unaffected', async () => {
  process.env.ATLAS_RPC_LIMIT = '5';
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

// Last in the file: it points the engine at a database that is not there.
test('/api/health checks the database, and says so when it cannot reach it', async () => {
  const ok = await handle(new Request('https://atlas.test/api/health'));
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ ok: true, database: 'ok' });
  const { configure } = await import('./engine/runtime');
  const nowhere = postgres('postgres://postgres:postgres@127.0.0.1:1/postgres', { max: 1, connect_timeout: 1, onnotice: () => {} });
  configure({ sql: nowhere, modules: {}, topicSecret: 'x', schema: SCHEMA });
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const down = await handle(new Request('https://atlas.test/api/health'));
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ ok: false, database: 'unreachable' });
  } finally {
    quiet.mockRestore();
    await nowhere.end();
  }
});
