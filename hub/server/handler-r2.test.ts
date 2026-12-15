// The HTTP handler with R2 configured by its environment: new bytes go to the bucket, ranged
// downloads stream back through the authorized route, and the cron runs the file sweep.
import postgres from 'postgres';
import { startFakeR2, type FakeR2 } from './fake-r2';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { ddl } from './engine/sql';
import { dropSchema } from './testing';

const DB = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const SCHEMA = `atlas_handler_r2_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
let handle: typeof import('./handler').handle;
let fileStorageFor: typeof import('./files').fileStorage;
let fake: FakeR2;
const legacyFileRows = (sql: postgres.Sql<Record<string, never>>) => sql.unsafe(`select count(*)::int as n from ${SCHEMA}.files`);

beforeAll(async () => {
  if (!/127\.0\.0\.1|localhost/.test(DB)) throw new Error('handler tests only run against a local database');
  const sql = postgres(DB, { max: 1, onnotice: () => {} });
  await sql.unsafe(ddl(SCHEMA));
  await sql.end();
  fake = await startFakeR2('atlas-handler-r2');
  process.env.ATLAS_DATABASE_URL = DB;
  process.env.ATLAS_SCHEMA = SCHEMA;
  process.env.ATLAS_TOPIC_SECRET = 'handler-r2-test-secret';
  process.env.ATLAS_REALTIME = 'off';
  process.env.ATLAS_PUBLIC_URL = 'https://atlas.test';
  process.env.WORKOS_CLIENT_ID = 'client_test';
  process.env.CRON_SECRET = 'cron-test-secret';
  process.env.R2_BUCKET = fake.bucket;
  process.env.R2_ENDPOINT = fake.endpoint;
  process.env.R2_ACCESS_KEY_ID = fake.credentials.accessKeyId;
  process.env.R2_SECRET_ACCESS_KEY = fake.credentials.secretAccessKey;
  delete process.env.R2_ACCOUNT_ID;
  handle = (await import('./handler')).handle;
  fileStorageFor = (await import('./files')).fileStorage;
});

afterAll(async () => {
  delete process.env.ATLAS_SCHEMA;
  const sql = postgres(DB, { max: 1, onnotice: () => {} });
  await dropSchema(sql, SCHEMA);
  await sql.end();
  await fake.close();
});

test('with R2 in the environment, an upload is stored in the bucket, not in the Postgres files table', async () => {
  const sql = postgres(DB, { max: 1, onnotice: () => {} });
  try {
    const link = await fileStorageFor(sql, SCHEMA, 'handler-r2-test-secret').uploadUrl({ target: 'board-h', owner: 'owner-h', workspace: 'workspace-h' });
    const path = new URL(link);
    const up = await handle(new Request(`https://atlas.test${path.pathname}${path.search}`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: new Uint8Array([9, 8, 7, 6]) }));
    expect(up.status).toBe(200);
    const { storageId } = (await up.json()) as { storageId: string };
    const [row] = await sql.unsafe(`select doc from ${SCHEMA}.documents where id = $1`, [storageId]);
    expect(row.doc).toMatchObject({ store: 'r2', key: `workspace-h/${row.doc.path}`, size: 4 });
    expect(fake.objects.get(`workspace-h/${row.doc.path}`)?.body.equals(Buffer.from([9, 8, 7, 6]))).toBe(true);
    expect((await legacyFileRows(sql))[0].n).toBe(0);
  } finally {
    await sql.end();
  }
});

test('the cron route runs the file sweep and the error digest, and refuses callers without the secret', async () => {
  const denied = await handle(new Request('https://atlas.test/api/jobs'));
  expect(denied.status).toBe(403);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2030-03-01T03:30:00Z'));
  try {
    const ran = await handle(new Request('https://atlas.test/api/jobs', { headers: { authorization: 'Bearer cron-test-secret' } }));
    expect(ran.status).toBe(200);
    expect(await ran.json()).toHaveProperty('ran');
  } finally {
    vi.useRealTimers();
  }
  const sql = postgres(DB, { max: 1, onnotice: () => {} });
  try {
    const days = await sql.unsafe(`select doc->>'day' as day from ${SCHEMA}.documents where tbl = 'errorDigests'`);
    expect(days.map((d) => d.day)).toEqual(['2030-03-01']);
  } finally {
    await sql.end();
  }
});

test('copying a readable attachment with missing bytes returns the same RPC error as the desktop', async () => {
  vi.stubEnv('ATLAS_DEV_AS', 'test|missing-attachment-owner');
  type Call = { kind: 'mutation' | 'query'; path: string; args: Record<string, unknown> };
  const rpcCalls = async (calls: Call[]) => {
    const waiting: Promise<unknown>[] = [];
    const response = await handle(new Request('https://atlas.test/api/rpc', {
      method: 'POST',
      headers: { authorization: 'Bearer dev', 'content-type': 'application/json' },
      body: JSON.stringify({ calls }),
    }), { waitUntil: (promise) => { waiting.push(promise); } });
    await Promise.all(waiting);
    expect(response.status).toBe(200);
    return await response.json() as unknown;
  };
  const rpc = async <T>(kind: Call['kind'], path: string, args: Call['args'] = {}) =>
    (await rpcCalls([{ kind, path, args }]) as { results: T[] }).results[0];
  const sql = postgres(DB, { max: 1 });
  try {
    await rpc('mutation', 'users:ensure');
    const { value: workspaceId } = await rpc<{ value: string }>('mutation', 'workspaces:create', { name: 'Missing bytes' });
    const { value: { me } } = await rpc<{ value: { me: { _id: string } } }>('query', 'workspaces:get', { workspaceId });
    const { value: sourceId } = await rpc<{ value: string }>('mutation', 'docs:create', { workspaceId, title: 'Source' });
    const { value: docId } = await rpc<{ value: string }>('mutation', 'docs:create', { workspaceId, title: 'Destination' });
    const link = await fileStorageFor(sql, SCHEMA, 'handler-r2-test-secret').uploadUrl({ target: sourceId, owner: me._id, workspace: workspaceId });
    const upload = await handle(new Request(link, { method: 'POST', body: 'image' }));
    expect(upload.status).toBe(200);
    const { storageId } = (await upload.json()) as { storageId: string };
    expect(await rpc('mutation', 'filesAccess:attach', { docId: sourceId, storageId, name: 'Image' })).toMatchObject({ status: 'success' });
    const [row] = await sql.unsafe(`select doc->>'key' as key from ${SCHEMA}.documents where id = $1`, [storageId]);
    expect(fake.objects.delete(String(row.key))).toBe(true);
    const errorData = { code: 'not_found', message: 'That file is no longer stored' };
    const error = { status: 'error', errorMessage: JSON.stringify(errorData), errorData };
    expect(await rpcCalls([
      { kind: 'mutation', path: 'filesAccess:copy', args: { docId, storageId } },
      { kind: 'mutation', path: 'filesAccess:copyBatch', args: { docId, storageIds: [storageId] } },
    ])).toEqual({ results: [error, error], receipts: true });
  } finally {
    vi.unstubAllEnvs();
    await sql.end();
  }
});
