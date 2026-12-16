// KOB-39: errors the app reports about itself. The browser's report endpoint (limits, validation) and
// the hook that records an RPC call which failed with a server error. Runs on its own schema in the
// local test database, like handler-platform.test.ts.
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { ddl } from './engine/sql';
import { dropSchema } from './testing';

const DB = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const SCHEMA = `atlas_errors_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
let handle: typeof import('./handler').handle;
let reportServerError: typeof import('./clientErrors').reportServerError;
let SERVER_REPORTS_PER_MINUTE: number;
let CLIENT_ERRORS_PER_MINUTE: number;
let sql: postgres.Sql<Record<string, never>>;
const later: Promise<unknown>[] = [];

beforeAll(async () => {
  if (!/127\.0\.0\.1|localhost/.test(DB)) throw new Error('handler tests only run against a local database');
  sql = postgres(DB, { max: 1, onnotice: () => {} });
  await sql.unsafe(ddl(SCHEMA));
  process.env.ATLAS_DATABASE_URL = DB;
  process.env.ATLAS_SCHEMA = SCHEMA;
  process.env.ATLAS_TOPIC_SECRET = 'client-errors-test-secret';
  process.env.ATLAS_REALTIME = 'off';
  process.env.WORKOS_CLIENT_ID = 'client_test';
  handle = (await import('./handler')).handle;
  ({ reportServerError, SERVER_REPORTS_PER_MINUTE, CLIENT_ERRORS_PER_MINUTE } = await import('./clientErrors'));
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.allSettled(later.splice(0));
  await sql.unsafe(`delete from ${SCHEMA}.documents where tbl = 'clientErrors'`);
  await sql.unsafe(`delete from ${SCHEMA}.rpc_calls`);
});

afterAll(async () => {
  delete process.env.ATLAS_SCHEMA;
  await dropSchema(sql, SCHEMA);
  await sql.end();
});

// The report limit counts in one-minute windows of the wall clock (server/rpcLimit.ts), so a test that
// counts to it pins Date first. Only Date: timers and the Postgres client run as usual. Unpinned, a minute
// that ended between the first report and the last started the count again.
const MINUTE = 60_000;
const pinDate = (at: number) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at);
};
const thisMinute = () => Math.floor(Date.now() / MINUTE) * MINUTE;

const saved = async () => {
  await Promise.allSettled(later.splice(0));
  return (
    await sql.unsafe(`select doc from ${SCHEMA}.documents where tbl = 'clientErrors' order by creation_time`)
  ).map((row) => row.doc as { source: string; message: string; route: string; count: number; commit?: string });
};

const post = (body: unknown, ip = '203.0.113.7') =>
  handle(
    new Request('https://atlas.test/api/client-error', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    { remoteAddress: ip, waitUntil: (p) => later.push(p) },
  );

const rpc = (calls: unknown[], headers: Record<string, string> = {}) =>
  handle(
    new Request('https://atlas.test/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ calls }),
    }),
    { remoteAddress: '198.51.100.20', waitUntil: (p) => later.push(p) },
  );

test('POST /api/client-error records a report from the browser, signed in or not', async () => {
  const res = await post({ message: 'TypeError: x is undefined', route: '/w/abcdefghij0123456789/docs?tab=1' });
  expect(res.status).toBe(204);
  expect(await saved()).toMatchObject([
    { source: 'browser', message: 'TypeError: x is undefined', route: '/w/:id/docs', count: 1 },
  ]);
});

test('a malformed or oversized report is refused and nothing is kept', async () => {
  expect((await post('not json')).status).toBe(400);
  expect((await post({ route: '/x' })).status).toBe(400);
  expect((await post({ message: '   ', route: '/x' })).status).toBe(400);
  expect((await post({ message: 'x', route: 7 })).status).toBe(400);
  expect((await post({ message: 'x'.repeat(5000), route: '/x' })).status).toBe(413);
  expect(await saved()).toEqual([]);
});

test('reports are limited per caller, and one caller cannot use up another’s', async () => {
  pinDate(thisMinute() + MINUTE / 2);
  for (let i = 0; i < 10; i++) expect((await post({ message: `Boom ${'x'.repeat(i)}`, route: '/' })).status).toBe(204);
  const refused = await post({ message: 'Boom again', route: '/' });
  expect(refused.status).toBe(429);
  expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
  expect((await post({ message: 'From elsewhere', route: '/' }, '198.51.100.9')).status).toBe(204);
  expect(await saved()).toHaveLength(11);
});

test('the limit is per minute of the clock: a new minute gives a new allowance', async () => {
  const next = thisMinute() + MINUTE;
  pinDate(next - 1);
  for (let i = 0; i < CLIENT_ERRORS_PER_MINUTE; i++)
    expect((await post({ message: `Late ${'x'.repeat(i)}`, route: '/' })).status).toBe(204);
  const refused = await post({ message: 'One too many', route: '/' });
  expect(refused.status).toBe(429);
  // The minute ends one millisecond later: the caller is told to wait the shortest time there is.
  expect(refused.headers.get('retry-after')).toBe('1');
  vi.setSystemTime(next);
  expect((await post({ message: 'A new minute', route: '/' })).status).toBe(204);
  const messages = (await saved()).map((row) => row.message);
  expect(messages).toHaveLength(CLIENT_ERRORS_PER_MINUTE + 1);
  expect(messages).toContain('A new minute');
  expect(messages).not.toContain('One too many');
});

test('a report does not use up the caller’s allowance for the app itself', async () => {
  for (let i = 0; i < 11; i++) await post({ message: 'Boom', route: '/' });
  const res = await rpc([{ kind: 'query', path: 'users:me', args: {} }]);
  expect(res.status).toBe(200);
});

test('an RPC call that fails with a server error is recorded, with its function and the commit', async () => {
  process.env.VERCEL_GIT_COMMIT_SHA = 'abc1234def';
  try {
    // Arguments the function does not take: the engine throws a plain Error, which the client sees as "Server Error".
    // Sent with no sign-in, it is the caller's own doing and anyone can send it: nothing is recorded (kob-499).
    const anonymous = await rpc([{ kind: 'query', path: 'users:me', args: { surprise: 'Ana Rao' } }]);
    expect(((await anonymous.json()) as { results: unknown[] }).results).toEqual([expect.objectContaining({ status: 'error', errorMessage: 'Server Error' })]);
    expect(await saved()).toEqual([]);
    process.env.ATLAS_DEV_AS = 'test|client-errors-signed-in';
    const res = await rpc([{ kind: 'query', path: 'users:me', args: { surprise: 'Ana Rao' } }], { authorization: 'Bearer dev' });
    const { results } = (await res.json()) as { results: { status: string; errorMessage: string }[] };
    expect(results).toEqual([expect.objectContaining({ status: 'error', errorMessage: 'Server Error' })]);
    const [row, ...others] = await saved();
    expect(others).toEqual([]);
    expect(row).toMatchObject({ source: 'server', route: 'users:me', count: 1, commit: 'abc1234def' });
    expect(row.message).toContain('ArgumentValidationError');
    expect(row.message).not.toContain('Ana Rao');
  } finally {
    delete process.env.ATLAS_DEV_AS;
    delete process.env.VERCEL_GIT_COMMIT_SHA;
  }
});

test('a path with more than one colon names no function: it is refused and nothing is recorded', async () => {
  const res = await rpc([{ kind: 'query', path: 'users:me:Acquisition Northwind', args: { surprise: true } }]);
  const { results } = (await res.json()) as { results: { status: string; errorMessage: string }[] };
  expect(results).toEqual([expect.objectContaining({ status: 'error', errorMessage: expect.stringContaining('Could not find public function') })]);
  expect(await saved()).toEqual([]);
});

test('an error a function throws on purpose is not recorded', async () => {
  const res = await rpc([{ kind: 'mutation', path: 'workspaces:create', args: { name: 'Nobody signed in' } }]);
  const { results } = (await res.json()) as { results: { status: string; errorMessage: string }[] };
  expect(results[0].status).toBe('error');
  expect(results[0].errorMessage).not.toBe('Server Error');
  expect(await saved()).toEqual([]);
});

test('a server error that keeps happening writes one row now and then, with how many it held back', async () => {
  const t = Date.now();
  await reportServerError('issues:list', new Error('connection 41 reset'), t);
  await reportServerError('issues:list', new Error('connection 42 reset'), t + 1_000);
  await reportServerError('issues:list', new Error('connection 43 reset'), t + 2_000);
  expect(await saved()).toMatchObject([{ route: 'issues:list', count: 1 }]);
  await reportServerError('issues:list', new Error('connection 44 reset'), t + 31_000);
  expect(await saved()).toMatchObject([{ route: 'issues:list', count: 4 }]);
});

test('however many different server errors there are, an instance records only so many a minute', async () => {
  const t = Date.now() + 10 * 60_000;
  for (let i = 0; i < SERVER_REPORTS_PER_MINUTE + 10; i++)
    await reportServerError('issues:vary', new Error(`unknown field f${'x'.repeat(i)}`), t);
  expect(await saved()).toHaveLength(SERVER_REPORTS_PER_MINUTE);
  // The next minute starts again.
  await reportServerError('issues:vary', new Error('a new minute'), t + 61_000);
  expect(await saved()).toHaveLength(SERVER_REPORTS_PER_MINUTE + 1);
});

test('reporting a server error never throws, even when it cannot be recorded', async () => {
  const quiet = (await import('vitest')).vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await sql.unsafe(`alter table ${SCHEMA}.documents rename to documents_away`);
    await expect(
      reportServerError('issues:other', new Error('cannot be written'), Date.now() + 100 * 60_000),
    ).resolves.toBeUndefined();
    // It tried, failed and said so in the log.
    expect(quiet).toHaveBeenCalledWith('[client-errors] could not record a server error', expect.anything());
  } finally {
    await sql.unsafe(`alter table ${SCHEMA}.documents_away rename to documents`);
    quiet.mockRestore();
  }
});

test('the SQL in docs/go-live.md for reading the reports works', async () => {
  const doc = readFileSync(new URL('../../docs/go-live.md', import.meta.url), 'utf8');
  const query = [...doc.matchAll(/```sql\n([\s\S]*?)```/g)]
    .map((m) => m[1])
    .find((q) => q.includes("tbl = 'clientErrors'"));
  expect(query).toBeDefined();
  await post({ message: 'Documented query', route: '/w/x/docs' });
  await Promise.allSettled(later.splice(0));
  const rows = await sql.unsafe(query!.replaceAll('atlas.', `${SCHEMA}.`).replace(/;\s*$/, ''));
  expect(rows).toMatchObject([{ source: 'browser', times: 1, route: '/w/x/docs', message: 'Documented query' }]);
  expect(rows[0].last_seen).toBeInstanceOf(Date);
});
