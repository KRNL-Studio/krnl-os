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
