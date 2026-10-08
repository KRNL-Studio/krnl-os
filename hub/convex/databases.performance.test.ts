import { expect, test } from 'vitest';
import postgres from 'postgres';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import { newId } from '../server/engine/ids';
import { compileDatabaseView } from '../server/engine/databaseQuery';
import type { Property } from '../shared/databases';
test('10,000 rows × 25 properties: filtered sorted pages take under 100 ms server-side', async () => {
  const t = setup();
  const owner = await signIn(t, 'Performance');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Performance' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: '10k leads' });
  const wide: Property[] = [
    { id: 'title', name: 'Name', type: 'title' },
    ...Array.from({ length: 24 }, (_, i) => ({ id: `p${i}`, name: `Property ${i}`, type: 'number' as const })),
  ];
  await owner.mutation(api.databases.properties, { databaseId, properties: wide });
  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres', {
    onnotice: () => {},
  });
  try {
    const members = await owner.query(api.members.list, { workspaceId });
    const memberId = members[0].member._id;
    for (let offset = 0; offset < 10000; offset += 500) {
      const rows = Array.from({ length: 500 }, (_, n) => {
        const i = offset + n;
        const values = {
          title: `Lead ${i}`,
          ...Object.fromEntries(
            Array.from({ length: 24 }, (_, j) => [`p${j}`, j === 3 ? i % 3 : (i * (j + 1)) % 10000]),
          ),
        };
        return {
          id: newId(10111),
          tbl: 'databaseRows',
          creation_time: Date.now() + i / 1000,
          doc: {
            workspaceId,
            databaseId,
            values,
            order: i,
            sequence: i + 1,
            createdBy: memberId,
            editedBy: memberId,
            editedAt: Date.now(),
            archived: false,
            searchText: `Lead ${i}`,
          },
        };
      });
      await sql`insert into ${sql(t.schema)}.documents ${sql(rows, 'id', 'tbl', 'creation_time', 'doc')}`;
    }
    await sql.unsafe(`analyze ${t.schema}.documents`);
    const timings: number[] = [];
    const request = {
      filters: { propertyId: 'p0', op: 'gte', value: 5000 },
      sorts: [
        { propertyId: 'p1', direction: 'desc' },
        { propertyId: 'p2', direction: 'asc' },
      ],
      groupBy: 'p3',
      totals: { p4: 'sum' },
    };
    for (let i = 0; i < 20; i++) {
      const page = await owner.query(api.databases.view, { databaseId, request });
      expect(page.rows).toHaveLength(100);
      expect(page.total).toBe(5000);
      const compiled = compileDatabaseView(databaseId, wide, request as any, `${t.schema}.documents`);
      const plan = await sql.unsafe(`explain (analyze, format json) ${compiled.text}`, compiled.values as never[]);
      timings.push((plan[0]['QUERY PLAN'] as any)[0]['Execution Time']);
    }
    const p95 = timings.sort((a, b) => a - b)[18];
    console.log(`Database 10k × 25 filtered/sorted/grouped p95: ${p95.toFixed(1)} ms`);
    expect(p95).toBeLessThan(100);
  } finally {
    await sql.end();
  }
});

test('search scopes 100,000 rows to one database and preserves nested numeric keyset order', async () => {
  const t = setup();
  const owner = await signIn(t, 'Search performance');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Search performance' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Search scope' });
  const by = (await owner.query(api.members.list, { workspaceId }))[0].member._id;
  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres', {
    onnotice: () => {},
    prepare: false,
  });
  const properties: Property[] = [{ id: 'title', name: 'Name', type: 'title' }];
  const other: (typeof databaseId)[] = [];
  for (let i = 0; i < 9; i++)
    other.push(await owner.mutation(api.databases.create, { workspaceId, name: `Background ${i}` }));
  await t.run(async (ctx) => {
    for (const id of [databaseId, ...other])
      await ctx.db.patch('databases', id, { rowCount: 10000, nextSequence: 10001 });
  });
  try {
    // Only fixture setup bypasses cell history: 100k actual row documents, each
    // database below the 50k cap, with the same broad prefix in every scope.
    for (let offset = 0; offset < 100000; offset += 1000) {
      const rows = Array.from({ length: 1000 }, (_, j) => {
        const i = offset + j;
        const scope = i < 10000 ? databaseId : other[Math.floor(i / 10000) - 1];
        return {
          id: newId(10111),
          tbl: 'databaseRows',
          creation_time: Date.now() + i / 1000,
          doc: {
            workspaceId,
            databaseId: scope,
            values: { title: `Lead ${i}` },
            order: i % 10000,
            sequence: i + 1,
            createdBy: by,
            editedBy: by,
            editedAt: Date.now(),
            archived: false,
            searchText: `Lead ${i}`,
          },
        };
      });
      await sql`insert into ${sql(t.schema)}.documents ${sql(rows, 'id', 'tbl', 'creation_time', 'doc')}`;
    }
    await sql.unsafe(`analyze ${t.schema}.documents`);
    const request = { search: 'Lead', nested: true, limit: 2 };
    const first = await owner.query(api.databases.view, { databaseId, request });
    expect(first.total).toBe(10000);
    expect(first.rows.map((r: any) => r.values.title)).toEqual(['Lead 0', 'Lead 1']);
    const next = await owner.query(api.databases.view, { databaseId, request: { ...request, cursor: first.cursor } });
    expect(next.rows.map((r: any) => r.values.title)).toEqual(['Lead 2', 'Lead 3']);
    const times: number[] = [];
    let plan: any;
    for (let i = 0; i < 20; i++) {
      const compiled = compileDatabaseView(databaseId, properties, request, `${t.schema}.documents`);
      const explained = await sql.unsafe(
        `explain (analyze, buffers, format json) ${compiled.text}`,
        compiled.values as never[],
      );
      plan = explained[0]['QUERY PLAN'][0];
      times.push(plan['Execution Time']);
    }
    const p95 = [...times].sort((a, b) => a - b)[18];
    console.log('100k scoped search SQL:', JSON.stringify({ p95, samples: times, plan }));
    // The existing search budget is end-to-end. This supplemental SQL-only
    // check uses the same ceiling; the browser benchmark still enforces paint.
    expect(p95).toBeLessThan(300);
  } finally {
    await sql.end();
  }
});

test('10,000 created rows undo as one batch under 15 seconds without losing values or history', async () => {
  const t = setup();
  const owner = await signIn(t, 'Undo performance');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Undo performance' });
  const wide: Property[] = [
    { id: 'title', name: 'Name', type: 'title' },
    ...Array.from({ length: 24 }, (_, i) => ({ id: `p${i}`, name: `Property ${i}`, type: 'number' as const })),
  ];
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Undo 10k', properties: wide });
  const batchId = '10k creation undo';
  let first: any;
  let last: any;
  for (let offset = 0; offset < 10000; offset += 500) {
    const added = await owner.mutation(api.databases.rowsAdd, {
      databaseId,
      batchId,
      rows: Array.from({ length: 500 }, (_, j) => ({
        title: `Lead ${offset + j}`,
        ...Object.fromEntries(Array.from({ length: 24 }, (_, k) => [`p${k}`, offset + j + k])),
      })),
    });
    first ??= added.ids[0];
    last = added.ids.at(-1);
  }
  const began = performance.now();
  const result = await owner.mutation(api.databases.undo, { databaseId, batchId, undoId: 'undo 10k' });
  const ms = performance.now() - began;
  console.log(`10k creation undo: ${ms.toFixed(1)} ms`);
  expect(ms).toBeLessThan(15000);
  expect(result).toEqual({ restored: 10000, conflicts: 0, cursor: null });
  expect((await owner.query(api.databases.get, { databaseId })).database.rowCount).toBe(0);
  expect((await owner.query(api.databases.view, { databaseId, request: {} })).total).toBe(0);
  expect(await t.run((ctx) => ctx.db.get('databaseRows', first))).toMatchObject({
    archived: true,
    values: { title: 'Lead 0', p0: 0 },
  });
  expect(await t.run((ctx) => ctx.db.get('databaseRows', last))).toMatchObject({
    archived: true,
    values: { title: 'Lead 9999', p23: 10022 },
  });
  const history = (await owner.query(api.databases.history, { databaseId, rowId: first })).page;
  expect(history).toHaveLength(2);
  expect(history).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'created', undoneBy: 'undo 10k', batchId }),
      expect.objectContaining({ propertyId: '__archived', before: false, after: true, batchId: 'undo 10k' }),
    ]),
  );
});
