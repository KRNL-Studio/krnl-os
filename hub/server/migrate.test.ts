// db:migrate on a live database: indexes are built concurrently, outside a transaction, and a
// build that was interrupted is redone on the next run.
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { migrate } from './engine/migrate';

// A database of its own: a concurrent index build waits for every open transaction in its database,
// and in the shared test database the rest of the suite always has some, so builds crawl. It is kept
// between runs (dropping a database forces a checkpoint, which is slow under the suite's writes);
// each run gets a schema of its own in it and drops that.
const base = new URL(process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres');
const database = 'atlas_migrate_test';
const admin = postgres(base.href, { max: 1, prepare: false, onnotice: () => {} });
const sql = postgres(Object.assign(new URL(base.href), { pathname: `/${database}` }).href, { max: 1, prepare: false, onnotice: () => {} });
const schemas: string[] = [];
beforeAll(async () => {
  const [found] = await admin.unsafe(`select 1 from pg_database where datname = $1`, [database]);
  if (!found)
    await admin.unsafe(`create database ${database}`).catch((err: { code?: string }) => {
      if (err.code !== '42P04') throw err; // another run made it first
    });
  await admin.end();
});
afterAll(async () => {
  for (const s of schemas) await sql.unsafe(`drop schema if exists ${s} cascade`);
  await sql.end({ timeout: 1 });
});

const indexes = async (schema: string) =>
  (await sql.unsafe(
    `select c.relname as name, i.indisvalid as valid from pg_index i join pg_class c on c.oid = i.indexrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1`,
    [schema],
  )) as unknown as { name: string; valid: boolean }[];

test('indexes are built concurrently, and an interrupted build is redone when the migration runs again', async () => {
  const schema = `m_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  schemas.push(schema);
  const ran: string[] = [];
  const recording = new Proxy(sql, {
    get: (target, key) => (key === 'unsafe' ? (text: string, args?: unknown[]) => (ran.push(text), target.unsafe(text, args as never)) : (target as any)[key]),
  });
  await migrate(recording, schema);
  const creates = ran.filter((s) => /create (unique )?index/i.test(s));
  expect(creates.length).toBeGreaterThan(50);
  expect(creates.every((s) => /index concurrently if not exists/.test(s))).toBe(true);
  const first = await indexes(schema);
  expect(first.every((i) => i.valid)).toBe(true);

  // A build killed part way leaves an invalid index that `if not exists` would keep forever.
  await sql.unsafe(`update pg_index set indisvalid = false where indexrelid = '${schema}.scheduled_due'::regclass`);
  await sql.unsafe(`drop index ${schema}.documents_by_creation_time_c`);
  ran.length = 0;
  await migrate(recording, schema);
  const after = await indexes(schema);
  expect(after.map((i) => i.name).sort()).toEqual(first.map((i) => i.name).sort());
  expect(after.every((i) => i.valid)).toBe(true);
  // Only the two broken indexes were touched.
  expect(ran.filter((s) => /create (unique )?index/i.test(s)).map((s) => /exists (\w+)/.exec(s)![1]).sort()).toEqual(['documents_by_creation_time_c', 'scheduled_due']);
});
