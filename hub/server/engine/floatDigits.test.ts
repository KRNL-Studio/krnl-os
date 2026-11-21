// KOB-61. Supabase's database has `extra_float_digits = 0` in its configuration file, so Postgres
// prints a double with 15 significant digits, and postgres.js reads results as text. A creation time
// such as 1761312345678.123 (16 digits) came back cut, and a cursor built from it started the next
// page before the row the last page ended on (cut down: a repeated row) or after it (cut up: a
// skipped one). These tests run the engine on a database that carries the same setting.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { queryGeneric } from 'convex/server';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { moduleLoaders } from '../modules';
import { configure, databaseView, newRoot, runInlineMutation, runQuery } from './runtime';
import { ddl } from './sql';

// A database of its own, so the setting reaches every connection made to it (as in production)
// without touching what the rest of the suite runs on. It is kept between runs, like migrate.test.ts's.
const base = new URL(process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres');
const database = 'atlas_float_digits_icu_test';
const schema = `fd_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
const admin = postgres(base.href, { max: 1, prepare: false, onnotice: () => {} });
let sql: postgres.Sql<Record<string, never>>;

// Rows created within one millisecond are 0.001 apart: 1761312345678.000, .001, .002, and so on.
// Printed with 15 digits, ten of them in a row are the same number.
const ROWS = 150;
const TIMES = Array.from({ length: ROWS }, (_, i) => Number(`1761312345678.${String(i).padStart(3, '0')}`));
const cut = (n: number) => Number(n.toPrecision(15));
const viewRow = (i: number) => `view_row_${String(i).padStart(3, '0')}`;

// Functions the app does not have: a page of a table, every row of it, and a page of a database view.
const probe = {
  tiedSearch: queryGeneric({
    handler: async (ctx) => (await ctx.db.query('messages').withSearchIndex('search_body', (q) => q.search('body', 'tied')).take(2)).map((row) => row._id),
  }),
  page: queryGeneric({
    handler: async (
      ctx: any,
      a: { cursor: string | null; endCursor?: string; numItems: number; order: 'asc' | 'desc'; byAt?: boolean },
    ) => {
      const table = ctx.db.query('githubDeliveries');
      const query = a.byAt ? table.withIndex('by_at', (r: any) => r.eq('at', 1)) : table;
      const page = await query
        .order(a.order)
        .paginate({ numItems: a.numItems, cursor: a.cursor, ...(a.endCursor ? { endCursor: a.endCursor } : {}) });
      return { ids: page.page.map((d: any) => d._id), isDone: page.isDone, continueCursor: page.continueCursor };
    },
  }),
  strings: queryGeneric({
    handler: async (ctx: any, a: { project?: string; cursor?: string; endCursor?: string; order: 'asc' | 'desc' }) => {
      const page = await ctx.db.query('historySessions')
        .withIndex('by_userId_and_project_and_endedAt', (q: any) => {
          const owner = q.eq('userId', 'test-user');
          return a.project === undefined ? owner : owner.eq('project', a.project);
        })
        .order(a.order)
        .paginate({ numItems: 1, cursor: a.cursor ?? null, endCursor: a.endCursor });
      return { projects: page.page.map((d: any) => d.project), continueCursor: page.continueCursor };
    },
  }),
  all: queryGeneric({
    handler: async (ctx: any) =>
      (await ctx.db.query('githubDeliveries').collect()).map((d: any) => ({ id: d._id, time: d._creationTime })),
  }),
  view: queryGeneric({
    handler: async (_ctx: any, a: { cursor: string | null }) => {
      const result = await databaseView('view_database', [], { limit: 4, cursor: a.cursor });
      return {
        ids: result.rows.map((r) => r._id),
        times: result.rows.map((r) => r._creationTime),
        cursor: result.cursor,
      };
    },
  }),
};

const query = (name: keyof typeof probe, args: Record<string, unknown> = {}) =>
  runQuery(newRoot(null), { component: '', udfPath: `probe:${name}` }, args);

let ids: string[] = [];

beforeAll(async () => {
  const [found] = await admin.unsafe(`select 1 from pg_database where datname = $1`, [database]);
  if (!found)
    await admin.unsafe(`create database ${database} template template0 locale_provider icu icu_locale 'en-US'`).catch((err: { code?: string }) => {
      if (err.code !== '42P04') throw err; // another run made it first
    });
  await admin.unsafe(`alter database ${database} set extra_float_digits = 0`);
  await admin.end();
  sql = postgres(Object.assign(new URL(base.href), { pathname: `/${database}` }).href, {
    max: 4,
    prepare: false,
    onnotice: () => {},
  });
  await sql.unsafe(ddl(schema));
  const modules = moduleLoaders();
  const app = modules[''];
  modules[''] = (file) => (file === 'probe' ? Promise.resolve(probe) : app(file));
  configure({ sql, schema, modules, topicSecret: 'float-digits-test-secret', notify: async () => {} });

  ids = await runInlineMutation(newRoot(null), async (ctx) => {
    const made: string[] = [];
    for (let i = 0; i < ROWS; i++) made.push(await ctx.db.insert('githubDeliveries', { deliveryId: `d${i}`, at: 1 }));
    return made;
  });
  // Give each row its own time, exactly as written above, and each row of a database view its own
  // sort key: 1, 1 + 2^-52, 1 + 2 * 2^-52 and so on, which 15 digits cannot tell apart.
  await sql.unsafe(
    `update ${schema}.documents d set creation_time = x.time from jsonb_to_recordset($1::text::jsonb) as x(id text, time double precision) where d.id = x.id`,
    [JSON.stringify(ids.map((id, i) => ({ id, time: TIMES[i] })))],
  );
  const rows = TIMES.map((time, i) => ({
    id: viewRow(i),
    time,
    doc: { databaseId: 'view_database', archived: false, order: 1 + i * Number.EPSILON, values: {} },
  }));
  await sql.unsafe(
    `insert into ${schema}.documents (id, tbl, creation_time, doc) select x.id, 'databaseRows', x.time, x.doc from jsonb_to_recordset($1::text::jsonb) as x(id text, time double precision, doc jsonb)`,
    [JSON.stringify(rows)],
  );
  await sql.unsafe(`insert into ${schema}.documents (id, tbl, creation_time, doc) values ('tie_a', 'messages', 1, '{"body":"tied"}'), ('tie_z', 'messages', 1, '{"body":"tied"}')`);
});
afterAll(async () => {
  await sql.unsafe(`drop schema if exists ${schema} cascade`);
  await sql.end({ timeout: 1 });
});

/** Read every page, handing each continue cursor on through `rewrite`. */
async function walk(args: Record<string, unknown>, rewrite: (cursor: string) => string = (c) => c) {
  const seen: string[] = [];
  let cursor: string | null = null;
  // A walk that cannot finish (it keeps meeting the same rows) fails here instead of hanging.
  for (let pages = 0; pages < ROWS; pages++) {
    const page: { ids: string[]; isDone: boolean; continueCursor: string } = await query('page', { ...args, cursor });
    seen.push(...page.ids);
    if (page.isDone) return seen;
    cursor = rewrite(page.continueCursor);
  }
  throw new Error(`still reading after ${ROWS} pages; ${seen.length} rows so far`);
}

/** A cursor as the engine handed it out before KOB-61: the creation time in key `at`, cut to 15 digits. */
const asBefore = (at: number) => (cursor: string) => {
  const keys = JSON.parse(cursor) as string[];
  keys[at] = JSON.stringify(cut(JSON.parse(keys[at])));
  return JSON.stringify(keys);
};

test('equal rank and creation time sort by descending document ID', async () => {
  expect(await query('tiedSearch')).toEqual(['tie_z', 'tie_a']);
});

test('the database prints doubles with 15 digits, as production does, and the test rows need more', async () => {
  expect((await sql.unsafe('show extra_float_digits'))[0].extra_float_digits).toBe('0');
  expect((await sql.unsafe(`select ${TIMES[3]}::float8::text as time`))[0].time).toBe('1761312345678');
  expect(new Set(TIMES.map(cut)).size).toBeLessThan(ROWS / 5);
  expect(new Set(TIMES).size).toBe(ROWS);
  // The table holds what was written, to the last bit.
  const held = await sql.unsafe(
    `select float8send(creation_time) as bits from ${schema}.documents where id = any($1::text[])`,
    [ids],
  );
  expect(held.map((r) => (r.bits as Buffer).readDoubleBE()).sort((a, b) => a - b)).toEqual(TIMES);
});

test('a creation time reads back as it was written, from a query and from a mutation', async () => {
  const seen = new Map(((await query('all')) as { id: string; time: number }[]).map((r) => [r.id, r.time]));
  expect(seen).toEqual(new Map(ids.map((id, i) => [id, TIMES[i]])));
  expect([...seen.values()]).toContain(1761312345678.123);
  const fromMutation = await runInlineMutation(newRoot(null), async (ctx) =>
    (await Promise.all(ids.map((id) => ctx.db.get(id as never)))).map((d: any) => d._creationTime),
  );
  expect(fromMutation).toEqual(TIMES);
});

test('every row of a paginated query is read once, in either order, however small the page', async () => {
  for (const numItems of [3, 4, 7]) {
    expect(await walk({ numItems, order: 'asc' })).toEqual(ids);
    expect(await walk({ numItems, order: 'desc' })).toEqual([...ids].reverse());
  }
});

test('every row of a paginated index range is read once', async () => {
  expect(await walk({ numItems: 4, order: 'asc', byAt: true })).toEqual(ids);
  expect(await walk({ numItems: 4, order: 'desc', byAt: true })).toEqual([...ids].reverse());
});

test('a query that reads its rows in batches sees each row once', async () => {
  // collect() reads 64 rows, then 256, each batch starting after the last row of the one before.
  expect(((await query('all')) as { id: string }[]).map((r) => r.id)).toEqual(ids);
});

test('a cursor handed out before the fix, with its time cut to 15 digits, still continues the walk', async () => {
  // The cut time is on the wrong side of the row it names for about half the cursors: after it
  // (rows skipped) or before it (rows repeated). Both must happen here.
  let after = 0;
  let before = 0;
  const cutOnTheWay = (cursor: string) => {
    const time = JSON.parse(JSON.parse(cursor)[0]) as number;
    if (cut(time) > time) after++;
    if (cut(time) < time) before++;
    return asBefore(0)(cursor);
  };
  expect(await walk({ numItems: 4, order: 'asc' }, cutOnTheWay)).toEqual(ids);
  expect(after).toBeGreaterThan(3);
  expect(before).toBeGreaterThan(3);
  expect(await walk({ numItems: 4, order: 'desc' }, asBefore(0))).toEqual([...ids].reverse());
  expect(await walk({ numItems: 4, order: 'asc', byAt: true }, asBefore(1))).toEqual(ids);
});

test('a page read again between two cursors from before the fix has the rows it had', async () => {
  const first = await query('page', { numItems: 4, order: 'asc', cursor: null });
  const second = await query('page', { numItems: 4, order: 'asc', cursor: first.continueCursor });
  const again = await query('page', {
    numItems: 4,
    order: 'asc',
    cursor: asBefore(0)(first.continueCursor),
    endCursor: asBefore(0)(second.continueCursor),
  });
  expect(again.ids).toEqual(second.ids);
});

test('a cursor from before the fix whose row has been deleted since repeats rows at worst, and skips none', async () => {
  for (const order of ['asc', 'desc'] as const) {
    const named = order === 'asc' ? ids : [...ids].reverse();
    // Positions whose cut time lies after the row (asc) or before it (desc) and so would skip, and others.
    for (const position of [7, 8, 9, 10, 11, 12, 77, 78, 79]) {
      const id = named[position];
      const index = ids.indexOf(id);
      const cursor = JSON.stringify([JSON.stringify(cut(TIMES[index])), JSON.stringify(id)]);
      await sql.unsafe(`delete from ${schema}.documents where id = $1`, [id]);
      try {
        const page = await query('page', { numItems: ROWS, order, cursor });
        const rest = named.slice(position + 1);
        expect(page.ids.slice(page.ids.length - rest.length)).toEqual(rest);
        expect(new Set(page.ids).size).toBe(page.ids.length);
        expect(page.ids.length - rest.length).toBeLessThanOrEqual(16); // the densest cluster the engine makes: rows 0.001 apart
      } finally {
        await sql.unsafe(
          `insert into ${schema}.documents (id, tbl, creation_time, doc) values ($1, 'githubDeliveries', $2, $3::text::jsonb)`,
          [id, TIMES[index], JSON.stringify({ deliveryId: `d${index}`, at: 1 })],
        );
      }
    }
  }
});

test('an anchor outside the index range uses the same fallback as a missing anchor', async () => {
  const foreign = 'cursor_outside_range';
  await sql.unsafe(`insert into ${schema}.documents (id, tbl, creation_time, doc) values ($1, 'githubDeliveries', $2, '{"at":2}')`, [foreign, TIMES.at(-1)! + 1000]);
  const cursor = (id: string) => JSON.stringify(['1', String(cut(TIMES[50])), JSON.stringify(id)]);
  for (const order of ['asc', 'desc'] as const) {
    for (const bound of ['cursor', 'endCursor'] as const) {
      const args = { byAt: true, order, numItems: ROWS, cursor: null };
      const missing = await query('page', { ...args, [bound]: cursor('cursor_missing_range') });
      const outside = await query('page', { ...args, [bound]: cursor(foreign) });
      expect(missing.ids.length).toBeGreaterThan(0);
      expect(missing.ids.length).toBeLessThan(ROWS);
      expect(outside.ids).toEqual(missing.ids);
    }
  }
});

test('a database view pages by sort keys that need more than 15 digits, and returns exact creation times', async () => {
  const rows: string[] = [];
  const times: number[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < ROWS; pages++) {
    const page: { ids: string[]; times: number[]; cursor: string | null } = await query('view', { cursor });
    rows.push(...page.ids);
    times.push(...page.times);
    if (!page.cursor) break;
    cursor = page.cursor;
  }
  expect(rows).toEqual(TIMES.map((_, i) => viewRow(i)));
  expect(times).toEqual(TIMES);
});

test('every transaction the engine opens goes through transact(), which sets extra_float_digits', () => {
  const source = fs.readFileSync(path.join(__dirname, 'runtime.ts'), 'utf8');
  expect(
    source.match(/\.begin\(/g),
    'Open transactions with transact(options, run) in runtime.ts, not sql.begin: it reads floats exactly (KOB-61).',
  ).toHaveLength(1);
  expect(source).toMatch(/set local extra_float_digits = 3/);
});

test('string index scans and both cursor bounds use UTF-8 byte order under an ICU locale', async () => {
  await sql.unsafe(`insert into ${schema}.documents (id, tbl, creation_time, doc)
    values ('project-a', 'historySessions', 1, '{"userId":"test-user","project":"a","endedAt":1}'),
           ('project-Z', 'historySessions', 2, '{"userId":"test-user","project":"Z","endedAt":2}')`);
  const first = await query('strings', { order: 'asc' });
  expect(first.projects).toEqual(['Z']);
  const bound = first.continueCursor;
  expect((await query('strings', { project: 'a', order: 'asc', cursor: bound })).projects).toEqual(['a']);
  expect((await query('strings', { project: 'a', order: 'desc', cursor: bound })).projects).toEqual([]);
  expect((await query('strings', { project: 'a', order: 'desc', endCursor: bound })).projects).toEqual(['a']);
  expect((await query('strings', { project: 'a', order: 'asc', endCursor: bound })).projects).toEqual([]);
});

test('an end cursor ignores keys beyond the index without relaxing JSONB validation', async () => {
  const first = await query('page', { numItems: 1, order: 'asc', cursor: null, byAt: true });
  const keys = JSON.parse(first.continueCursor) as string[];
  const page = (endCursor: string) => query('page', { numItems: 1, order: 'asc', cursor: null, byAt: true, endCursor });
  for (const unused of [JSON.stringify('unused\0'), 'unused is not JSON']) {
    const end = JSON.stringify([...keys, unused]);
    await expect(page(end)).resolves.toMatchObject({ ids: [ids[0]], continueCursor: end });
  }
  await expect(page(JSON.stringify([JSON.stringify({ 'bad\0': true }), ...keys.slice(1)]))).rejects.toThrow();
});
