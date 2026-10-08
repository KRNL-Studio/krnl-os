import { writeFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import postgres from 'postgres';
import type { Id } from './_generated/dataModel';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import { newId } from '../server/engine/ids';
import { compileDatabaseView } from '../server/engine/databaseQuery';
import type { Property, ViewRequest } from '../shared/databases';

// The test owns a temporary schema on the track's test database; no production seed.
test('10,000 rows with 25 properties, two relations, rollup and formula preserve SQL paging and refresh', async () => {
  const t = setup();
  const owner = await signIn(t, 'Relations Performance');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Relations Performance' });
  const targetId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Companies',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'amount', name: 'Amount', type: 'number' },
    ],
  });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: '10k Leads' });
  const properties: Property[] = [
    { id: 'title', name: 'Name', type: 'title' },
    ...Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, name: `Number ${i}`, type: 'number' as const })),
    { id: 'company', name: 'Company', type: 'relation', settings: { relation: { databaseId: targetId } } },
    { id: 'other', name: 'Other', type: 'relation', settings: { relation: { databaseId: targetId } } },
    {
      id: 'total',
      name: 'Total',
      type: 'rollup',
      settings: { rollup: { relationId: 'company', propertyId: 'amount', operation: 'sum' } },
    },
    {
      id: 'score',
      name: 'Score',
      type: 'formula',
      settings: { formula: { expression: 'prop("Number 1") + prop("Total") * 2', resultType: 'number' } },
    },
  ];
  await owner.mutation(api.databases.properties, { databaseId, properties });
  const request: ViewRequest = {
    filters: { propertyId: 'total', op: 'gte', value: 500 },
    sorts: [
      { propertyId: 'score', direction: 'desc' },
      { propertyId: 'p2', direction: 'asc' },
    ],
    groupBy: 'p3',
    totals: { p4: 'sum' },
  };
  await owner.mutation(api.databases.saveView, { databaseId, name: 'Computed', type: 'table', config: request });
  const database = (await owner.query(api.databases.get, { databaseId })).database;
  const paired = (id: string) =>
    database.properties.find((p: Property) => p.id === id)!.settings!.relation!.pairedPropertyId!;
  const members = await owner.query(api.members.list, { workspaceId });
  const memberId = members[0].member._id;
  const targetIds = Array.from({ length: 1000 }, () => newId(10111) as Id<'databaseRows'>);
  const rowIds = Array.from({ length: 10000 }, () => newId(10111) as Id<'databaseRows'>);
  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL!, { onnotice: () => {} });
  const now = Date.now();
  const rowDoc = (db: string, values: Record<string, unknown>, order: number) => ({
    workspaceId,
    databaseId: db,
    values,
    order,
    sequence: order + 1,
    createdBy: memberId,
    editedBy: memberId,
    editedAt: now,
    archived: false,
    searchText: String(values.title),
  });
  const insert = async (rows: { id: string; tbl: string; creation_time: number; doc: Record<string, unknown> }[]) => {
    for (let offset = 0; offset < rows.length; offset += 1000)
      await sql.unsafe(
        `insert into ${t.schema}.documents select * from jsonb_to_recordset($1::text::jsonb) as x(id text, tbl text, creation_time double precision, doc jsonb)`,
        [JSON.stringify(rows.slice(offset, offset + 1000))],
      );
  };
  try {
    await insert(
      targetIds.map((id, i) => ({
        id,
        tbl: 'databaseRows',
        creation_time: now + i / 1000,
        doc: rowDoc(
          targetId,
          {
            title: `Company ${i}`,
            amount: i,
            [paired('company')]: rowIds.filter((_, n) => n % 1000 === i),
            [paired('other')]: rowIds.filter((_, n) => (n + 1) % 1000 === i),
          },
          i,
        ),
      })),
    );
    await insert(
      rowIds.map((id, i) => ({
        id,
        tbl: 'databaseRows',
        creation_time: now + i / 1000,
        doc: rowDoc(
          databaseId,
          {
            title: `Lead ${i}`,
            ...Object.fromEntries(
              Array.from({ length: 20 }, (_, j) => [`p${j}`, j === 3 ? i % 3 : (i * (j + 1)) % 10000]),
            ),
            company: [targetIds[i % 1000]],
            other: [targetIds[(i + 1) % 1000]],
            total: i % 1000,
            score: ((i * 2) % 10000) + (i % 1000) * 2,
          },
          i,
        ),
      })),
    );
    const edges = rowIds.flatMap((id, i) =>
      ['company', 'other'].flatMap((propertyId) => {
        const target = targetIds[(i + (propertyId === 'other' ? 1 : 0)) % 1000];
        return [
          { sourceId: id, propertyId, targetId: target, databaseId },
          { sourceId: target, propertyId: paired(propertyId), targetId: id, databaseId: targetId },
        ].map((doc) => ({ id: newId(10120), tbl: 'databaseRelationEdges', creation_time: now + i / 1000, doc }));
      }),
    );
    await insert(edges);
    await t.run(async (ctx) => {
      await ctx.db.patch('databases', databaseId, { rowCount: 10000, nextSequence: 10001 });
      await ctx.db.patch('databases', targetId, { rowCount: 1000, nextSequence: 1001 });
    });
    await sql.unsafe(`analyze ${t.schema}.documents`);
    const sqlTimes: number[] = [];
    const apiTimes: number[] = [];
    const compiled = compileDatabaseView(databaseId, database.properties, request, `${t.schema}.documents`);
    for (let sample = 0; sample < 20; sample++) {
      const start = performance.now();
      const page = await owner.query(api.databases.view, { databaseId, request });
      apiTimes.push(performance.now() - start);
      expect(page.rows).toHaveLength(100);
      expect(page.total).toBe(5000);
      expect(page.rows[0].values.score).toBeGreaterThan(0);
      const plan = await sql.unsafe(`explain (analyze, format json) ${compiled.text}`, compiled.values as never[]);
      sqlTimes.push(Number(plan[0]['QUERY PLAN'][0]['Execution Time']));
    }
    const refreshTimes: number[] = [];
    for (let sample = 0; sample < 20; sample++) {
      const start = performance.now();
      await owner.mutation(api.databases.rowsUpdate, {
        databaseId: targetId,
        edits: [{ rowId: targetIds[900], values: { amount: 900 + sample } }],
      });
      refreshTimes.push(performance.now() - start);
    }
    const sourceId = rowIds[900];
    const refreshed = await t.run(async (ctx) => (await ctx.db.get('databaseRows', sourceId as never))!.values);
    expect(refreshed.total).toBe(919);
    expect(refreshed.score).toBe(1800 + 919 * 2);
    const p95 = (values: number[]) => [...values].sort((a, b) => a - b)[18];
    const report = {
      scenario: '10k x 25; two reciprocal relations, rollup, formula',
      sqlP95Ms: p95(sqlTimes),
      apiP95Ms: p95(apiTimes),
      refresh10DependentsP95Ms: p95(refreshTimes),
      sqlSamplesMs: sqlTimes,
      apiSamplesMs: apiTimes,
      refreshSamplesMs: refreshTimes,
    };
    console.log(JSON.stringify(report));
    await writeFile('/tmp/atlas-db-relations-performance.json', JSON.stringify(report, null, 2));
    expect(p95(sqlTimes)).toBeLessThan(100);
  } finally {
    await sql.end();
  }
}, 120000);
