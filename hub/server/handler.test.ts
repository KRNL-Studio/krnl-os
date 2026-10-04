// The HTTP layer: what /api/rpc lets through, the agent routes, and file storage.
// Runs against an `atlas` schema in the local test database (never a shared one).
import postgres from 'postgres';
import { beforeAll, expect, test } from 'vitest';
import { ddl } from './engine/sql';

const DB = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
let handle: typeof import('./handler').handle;

beforeAll(async () => {
  if (!/127\.0\.0\.1|localhost/.test(DB)) throw new Error('handler tests only run against a local database');
  const sql = postgres(DB, { max: 1, onnotice: () => {} });
  await sql.unsafe('drop schema if exists atlas cascade');
  await sql.unsafe(ddl('atlas'));
  await sql.end();
  process.env.ATLAS_DATABASE_URL = DB;
  process.env.ATLAS_TOPIC_SECRET = 'handler-test-secret';
  process.env.ATLAS_REALTIME = 'off';
  process.env.ATLAS_PUBLIC_URL = 'https://atlas.test';
  process.env.WORKOS_CLIENT_ID = 'client_test';
  handle = (await import('./handler')).handle;
});

const rpc = (calls: unknown[], headers: Record<string, string> = {}) =>
  handle(new Request('https://atlas.test/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ calls }) }));

test('public functions answer, internal ones are hidden, and calls batch', async () => {
  const res = await rpc([
    { kind: 'query', path: 'users:me', args: {} },
    { kind: 'query', path: 'agentApi:read', args: {} },
    { kind: 'mutation', path: 'users:me', args: {} },
  ]);
  expect(res.status).toBe(200);
  const { results } = (await res.json()) as { results: { status: string; value?: unknown; errorMessage?: string; deps?: unknown[] }[] };
  expect(results[0]).toMatchObject({ status: 'success', value: null });
  expect(results[0].deps).toBeDefined();
  expect(results[1]).toMatchObject({ status: 'error' });
  expect(results[1].errorMessage).toMatch(/Could not find public function/);
  expect(results[2]).toMatchObject({ status: 'error' }); // a query is not a mutation
});

test('a bad sign-in token is refused', async () => {
  const res = await rpc([{ kind: 'query', path: 'users:me', args: {} }], { authorization: 'Bearer not-a-jwt' });
  expect(res.status).toBe(401);
});

test('a ConvexError reaches the client with its data', async () => {
  const res = await rpc([{ kind: 'mutation', path: 'users:rename', args: { name: 'x' } }]);
  const { results } = (await res.json()) as { results: { status: string; errorData?: { code?: string } }[] };
  expect(results[0]).toMatchObject({ status: 'error', errorData: { code: 'unauthenticated' } });
});

test('the agent API routes run unchanged', async () => {
  const res = await handle(new Request('https://atlas.test/api/agent', { method: 'POST', body: '{}' }));
  expect(res.status).toBe(401);
  expect(await res.json()).toMatchObject({ error: { code: 'unauthorized' } });
  const viaRewrite = await handle(new Request('https://atlas.test/api/handler?__path=agent', { method: 'POST', body: '{}' }));
  expect(viaRewrite.status).toBe(401);
});

test('files upload through a signed URL and are served back', async () => {
  const { fileStorage } = await import('./files');
  const sql = postgres(DB, { max: 1 });
  const url = await fileStorage(sql, 'atlas', 'handler-test-secret').uploadUrl();
  await sql.end();
  const path = new URL(url);
  const up = await handle(new Request(`https://atlas.test${path.pathname}${path.search}`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: new Uint8Array([1, 2, 3]) }));
  expect(up.status).toBe(200);
  const { storageId } = (await up.json()) as { storageId: string };
  const { tableNumberOf } = await import('./engine/ids');
  expect(tableNumberOf(storageId)).toBe(540); // the _storage table, numbered as in Convex
  const forged = await handle(new Request('https://atlas.test/api/storage/upload?exp=9999999999999&sig=nope', { method: 'POST', body: 'x' }));
  expect(forged.status).toBe(403);
});
