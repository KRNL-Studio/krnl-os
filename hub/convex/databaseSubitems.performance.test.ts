import { expect, test } from 'vitest';
import { writeFileSync } from 'node:fs';
import postgres from 'postgres';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import { newId } from '../server/engine/ids';
import { compileDatabaseView } from '../server/engine/databaseQuery';
import { nestedRows } from '../shared/databaseHierarchy';
import type { Property, ViewRequest } from '../shared/databases';

test('10,000 rows × 25 properties with 2,000 sub-items: nested filtered sorted query stays under 100 ms p95', async () => {
  const t = setup();
  const owner = await signIn(t, 'Nested performance');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Nested performance' });
  const properties: Property[] = [
    { id: 'title', name: 'Name', type: 'title' },
    ...Array.from({ length: 24 }, (_, i) => ({ id: `p${i}`, name: `Property ${i}`, type: 'number' as const })),
  ];
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Nested 10k', properties });
  const memberId = (await owner.query(api.members.list, { workspaceId }))[0].member._id;
  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL!, { onnotice: () => {} });
  const ids = Array.from({ length: 10000 }, () => newId(10111));
  try {
    for (let offset = 0; offset < 10000; offset += 500) {
      const rows = Array.from({ length: 500 }, (_, n) => {
        const i = offset + n;
        const parent = i >= 8000 ? i - 8000 : undefined;
        const values = {
          title: `Lead ${i}`,
          ...Object.fromEntries(
            Array.from({ length: 24 }, (_, j) => [`p${j}`, j === 3 ? i % 3 : (i * (j + 1)) % 10000]),
          ),
        };
        return {
          id: ids[i],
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
            ...(parent !== undefined
              ? { parentId: ids[parent], ancestors: [ids[parent]], hierarchyOrder: [parent, i] }
              : {}),
          },
        };
      });
      await sql`insert into ${sql(t.schema)}.documents ${sql(rows, 'id', 'tbl', 'creation_time', 'doc')}`;
    }
    await sql.unsafe(`analyze ${t.schema}.documents`);
    const request: ViewRequest = {
      nested: true,
      filters: { propertyId: 'p0', op: 'gte', value: 8000 },
      sorts: [
        { propertyId: 'p1', direction: 'desc' },
        { propertyId: 'p2', direction: 'asc' },
      ],
      groupBy: 'p3',
      totals: { p4: 'sum' },
    };
    let lastPlan: unknown;
    const execution: number[] = [];
    const apiTimes: number[] = [];
    const flatten: number[] = [];
    for (let i = 0; i < 20; i++) {
      const start = performance.now();
      const page = await owner.query(api.databases.view, { databaseId, request });
      apiTimes.push(performance.now() - start);
      expect(page.total).toBe(2000);
      expect(page.rows.filter((r: any) => !r.contextOnly)).toHaveLength(100);
      expect(page.rows.some((r: any) => r.contextOnly)).toBe(true);
      const before = performance.now();
      nestedRows(page.rows, new Set());
      flatten.push(performance.now() - before);
      const compiled = compileDatabaseView(databaseId, properties, request, `${t.schema}.documents`);
      const plan = await sql.unsafe(`explain (analyze, format json) ${compiled.text}`, compiled.values as never[]);
      lastPlan = plan[0]['QUERY PLAN'];
      execution.push(plan[0]['QUERY PLAN'][0]['Execution Time']);
    }
    const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[18];
    console.log(
      `Nested 10k × 25 / 2k sub-items: SQL p95 ${p95(execution).toFixed(1)} ms; complete API p95 ${p95(apiTimes).toFixed(1)} ms; page flatten p95 ${p95(flatten).toFixed(3)} ms`,
    );
    if (process.env.ATLAS_DATABASE_PERF_REPORT)
      writeFileSync(
        process.env.ATLAS_DATABASE_PERF_REPORT,
        JSON.stringify({ sqlP95: p95(execution), apiP95: p95(apiTimes), flattenP95: p95(flatten), lastPlan }, null, 2),
      );
    expect(p95(execution)).toBeLessThan(100);
    const page = await owner.query(api.databases.view, { databaseId, request: { nested: true, limit: 500 } });
    expect(page.rows).toHaveLength(500);
    expect(
      nestedRows(page.rows, new Set())
        .slice(0, 4)
        .map((r) => r._id),
    ).toEqual([ids[0], ids[8000], ids[1], ids[8001]]);
  } finally {
    await sql.end();
  }
}, 60_000);
