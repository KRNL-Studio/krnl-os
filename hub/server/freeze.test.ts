// The write freeze for the move to the Rust core (server/freeze.ts, docs/cutover.md): with ATLAS_WRITE_FREEZE=1
// reads still answer and every change is refused, through the engine and on the routes that write beside it, and
// nothing is stored. Off, nothing changes. Runs on its own schema in the local test database.
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { ddl } from './engine/sql';
import { FROZEN_MESSAGE, keepsWriting, writableWhileFrozen, writesFrozen } from './freeze';

const DB = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const SCHEMA = `atlas_freeze_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
let handle: typeof import('./handler').handle;
let sql: postgres.Sql<Record<string, never>>;

beforeAll(async () => {
  if (!/127\.0\.0\.1|localhost/.test(DB)) throw new Error('freeze tests only run against a local database');
  sql = postgres(DB, { max: 1, onnotice: () => {} });
  await sql.unsafe(ddl(SCHEMA));
  process.env.ATLAS_DATABASE_URL = DB;
  process.env.ATLAS_SCHEMA = SCHEMA;
  process.env.ATLAS_TOPIC_SECRET = 'freeze-test-secret';
  process.env.ATLAS_REALTIME = 'off';
  process.env.ATLAS_DEV_AS = 'test|freeze-owner';
  process.env.CRON_SECRET = 'freeze-cron';
  handle = (await import('./handler')).handle;
});

afterEach(() => {
  delete process.env.ATLAS_WRITE_FREEZE;
});

afterAll(async () => {
  delete process.env.ATLAS_SCHEMA;
  delete process.env.ATLAS_DEV_AS;
  delete process.env.CRON_SECRET;
  // No write here schedules a job and the job sweep is refused, so nothing runs in the schema as it goes. A plain
  // drop also keeps this commit whole on the commit production runs, which has no dropSchema (docs/cutover.md).
  await sql.unsafe(`drop schema if exists ${SCHEMA} cascade`);
  await sql.end();
});

type Result = { status: string; value?: unknown; errorMessage?: string; errorData?: { code?: string; message?: string } };

async function rpc(kind: 'query' | 'mutation', path: string, args: unknown): Promise<Result> {
  const res = await handle(
    new Request('https://atlas.test/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer dev' },
      body: JSON.stringify({ calls: [{ kind, path, args }] }),
    }),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { results: Result[] }).results[0];
}

const rows = async () => Number((await sql.unsafe(`select count(*)::int as n from ${SCHEMA}.documents`))[0].n);
const get = (path: string, headers: Record<string, string> = {}) => handle(new Request(`https://atlas.test${path}`, { headers }));

test('only exactly "1" turns the freeze on', () => {
  expect(writesFrozen({})).toBe(false);
  for (const off of ['', '0', 'true', 'yes', ' 1']) expect(writesFrozen({ ATLAS_WRITE_FREEZE: off })).toBe(false);
  expect(writesFrozen({ ATLAS_WRITE_FREEZE: '1' })).toBe(true);
});

test('frozen, reads answer, every change is refused with a message a person can read, and nothing is stored', async () => {
  // Before the freeze: a person and a workspace.
  expect(await rpc('mutation', 'users:ensure', {})).toMatchObject({ status: 'success' });
  const made = await rpc('mutation', 'workspaces:create', { name: 'Before the move' });
  expect(made).toMatchObject({ status: 'success' });
  const health = await (await get('/api/health')).json();
  expect(health).not.toHaveProperty('frozen');

  process.env.ATLAS_WRITE_FREEZE = '1';
  const before = await rows();
  expect(await (await get('/api/health')).json()).toMatchObject({ ok: true, frozen: true });
  const mine = await rpc('query', 'workspaces:mine', {});
  expect(mine.status).toBe('success');
  expect(JSON.stringify(mine.value)).toContain('Before the move');

  for (const [path, args] of [
    ['workspaces:create', { name: 'During the move' }],
    ['users:rename', { name: 'Someone else' }],
  ] as const) {
    const refused = await rpc('mutation', path, args);
    expect(refused, path).toMatchObject({ status: 'error', errorData: { code: 'frozen', message: FROZEN_MESSAGE } });
  }
  // The routes that write beside the engine.
  const upload = await handle(new Request('https://atlas.test/api/storage/upload', { method: 'POST', body: 'x' }));
  expect(upload.status).toBe(503);
  expect(await upload.json()).toMatchObject({ frozen: true, error: FROZEN_MESSAGE });
  const jobs = await get('/api/jobs', { authorization: 'Bearer freeze-cron' });
  expect(jobs.status).toBe(503);
  expect((await get('/api/jobs')).status).toBe(403);
  const backup = await handle(new Request('https://atlas.test/api/backup/v1/sessions', { method: 'POST', body: '{}' }));
  expect(backup.status).toBe(503);
  for (const [method, path] of [
    ['POST', '/api/attachments/start'],
    ['PUT', '/api/attachments/00000000-0000-4000-8000-000000000000/chunk/0'],
    ['POST', '/api/attachments/00000000-0000-4000-8000-000000000000/finish'],
  ] as const) {
    const res = await handle(new Request(`https://atlas.test${path}`, { method, headers: { authorization: 'Bearer dev' }, body: '{}' }));
    expect(res.status, path).toBe(503);
  }
  const uploads = Number((await sql.unsafe(`select count(*)::int as n from ${SCHEMA}.file_uploads`))[0].n);
  expect(uploads).toBe(0);
  expect(await rows()).toBe(before);

  // Unfrozen (the rollback), changes go through again.
  delete process.env.ATLAS_WRITE_FREEZE;
  expect(await rpc('mutation', 'workspaces:create', { name: 'After the rollback' })).toMatchObject({ status: 'success' });
  expect(await rows()).toBeGreaterThan(before);
  expect(await (await get('/api/health')).json()).not.toHaveProperty('frozen');
});

test('frozen, a device key still reads and its writes are refused; nothing the export carries changes', async () => {
  const workspaceId = (await rpc('mutation', 'workspaces:create', { name: 'Agents' })).value as string;
  const made = await rpc('mutation', 'keys:create', { workspaceId, label: 'Laptop' });
  expect(made.status).toBe('success');
  const { key } = made.value as { key: string };
  const agent = async (action: string, session: string) => {
    const res = await handle(
      new Request('https://atlas.test/api/agent', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'claude-code@freeze', action, args: {}, session: { cli: 'claude', id: session, cwd: 'krnl-os' } }),
      }),
    );
    return { status: res.status, text: await res.text() };
  };
  // The first call makes the device's agent, a write, so it comes before the freeze.
  expect((await agent('issues', '7f3a91c2-0d4e-4b6a-9c1f-2e5d8a7b6c40')).status).toBe(200);
  // A key idle long enough that marking a session seen would note its use (convex/agentApi.ts agentFor).
  await sql.unsafe(`update ${SCHEMA}.documents set doc = jsonb_set(doc, '{lastUsedAt}', '1') where tbl = 'apiKeys'`);
  // Every row an export can carry: all but the rate limiter's buckets and the sign-in times.
  const carried = async () =>
    (await sql.unsafe(`select md5(coalesce(string_agg(id || doc::text, ',' order by id), '')) as h from ${SCHEMA}.documents where tbl not like 'rateLimiter%' and tbl <> 'signIns'`))[0].h;

  process.env.ATLAS_WRITE_FREEZE = '1';
  const before = await carried();
  // A read takes from the key's rate limit, which still counts, and answers. Its new session is not marked.
  expect(await agent('issues', '7f3a0b11-9e2d-4c3f-8a5b-1d6e7f8a9b20')).toMatchObject({ status: 200 });
  expect(await carried()).toBe(before);
  const write = await agent('checkin', '7f3a0b11-9e2d-4c3f-8a5b-1d6e7f8a9b20');
  expect(write.status).not.toBe(200);
  expect(write.text).toContain(FROZEN_MESSAGE);
  // Nothing else gets the same pass.
  expect(await rpc('mutation', 'workspaces:create', { name: 'Still frozen' })).toMatchObject({ status: 'error', errorData: { code: 'frozen' } });
  expect(await carried()).toBe(before);
});

test('only counters in tables no export carries keep writing while frozen', async () => {
  for (const path of ['signInLimits:take', 'publicLimits:take', 'signIns:started']) expect(keepsWriting('', path), path).toBe(true);
  expect(keepsWriting('rateLimiter', 'lib:rateLimit')).toBe(true);
  // liveSessions:seen also notes the key's use and can add the agent's member row.
  for (const path of ['liveSessions:seen', 'workspaces:create', 'users:ensure', 'keys:create', 'agentApi:write']) expect(keepsWriting('', path), path).toBe(false);
  // A component's own name does not let an app function of the same path through.
  expect(keepsWriting('', 'lib:rateLimit')).toBe(false);
  // And what they reach: the rate limiter's tables and signIns, nothing an export carries.
  expect(writableWhileFrozen('rateLimiter', 'rateLimits')).toBe(true);
  expect(writableWhileFrozen('', 'signIns')).toBe(true);
  for (const table of ['apiKeys', 'members', 'grants', 'runs', 'liveSessions', 'issues', '_storage']) expect(writableWhileFrozen('', table), table).toBe(false);
});
