// Loopback-only fixture. It runs the real engine, SQL, CRUD and live notices with a
// fixed synthetic identity. This module is bundled only by the benchmark scripts.
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { convexToJson, jsonToConvex } from 'convex/values';
import { configure, depsOf, newRoot, runMutation, runQuery, runInlineMutation, writesOf } from '../../server/engine/runtime';
import { ddl } from '../../server/engine/sql';
import { compileDatabaseView } from '../../server/engine/databaseQuery';
import { moduleLoaders } from '../../server/modules';
import { databaseAction } from '../../convex/databaseAgent';
import { seedDatabase, benchmarkProperties, benchmarkValues, importProperties } from '../../scripts/seed-databases';
import { displayValue } from '../../shared/databases';
import Papa from 'papaparse';

export async function fixture() {
  const url = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw new Error('Benchmarks require loopback test Postgres');
  const sql = postgres(url, { prepare: false, max: 4, onnotice: () => {} });
  const schema = `db_bench_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  await sql.unsafe(ddl(schema));
  const notices: { topic: string; tables: string[] }[] = [];
  const identity = { issuer: 'test', subject: 'Benchmark', tokenIdentifier: 'test|Benchmark', name: 'Benchmark', email: 'benchmark@example.com' };
  configure({ sql, schema, modules: moduleLoaders(), topicSecret: 'local-benchmark-only', notify: async (_tx, topic, tables) => { notices.push({ topic, tables }); } });
  const path = (udfPath: string) => ({ component: '', udfPath });
  const call = async (kind: string, udfPath: string, args: any) => {
    const root = newRoot(identity);
    const value = kind === 'query' ? await runQuery(root, path(udfPath), args) : await runMutation(root, path(udfPath), args);
    await Promise.allSettled(root.background);
    return { status: 'success', value: convexToJson(value), ...(kind === 'query' ? { deps: depsOf(root) } : { writes: writesOf(root) }) };
  };
  try {
    const seeded = await seedDatabase(identity);
    await sql.unsafe(`analyze ${schema}.documents`);
    const workspace = (await call('query', 'workspaces:get', { workspaceId: seeded.workspaceId })).value;
    notices.length = 0;
    const csv = Papa.unparse({ fields: importProperties.map((p) => p.name), data: Array.from({ length: 10000 }, (_, i) => {
      const values = benchmarkValues(i);
      return importProperties.map((p) => p.type === 'date' ? (values[p.id] as { start: string }).start : displayValue(values[p.id], p));
    }) });
    return { ...seeded, schema, workspace, csv, notices, call,
      explain: async () => {
        const request = { filters: { propertyId: 'amount', op: 'gte', value: 5000 }, sorts: [{ propertyId: 'n0', direction: 'desc' }, { propertyId: 'n1', direction: 'asc' }], groupBy: 'status', totals: { amount: 'sum' } };
        const compiled = compileDatabaseView(seeded.databaseId, benchmarkProperties, request as any, `${schema}.documents`);
        const result = await sql.unsafe(`explain (analyze, format json) ${compiled.text}`, compiled.values as never[]);
        return result[0]['QUERY PLAN'][0]['Execution Time'] as number;
      },
      agentQuery: async () => {
        const root = newRoot(identity);
        return runInlineMutation(root, async (ctx) => {
          const me = await ctx.db.query('members').withIndex('by_workspaceId_and_kind', (q: any) => q.eq('workspaceId', seeded.workspaceId).eq('kind', 'human')).first();
          return databaseAction(ctx, me, 'db_query', { database: seeded.databaseId, sorts: [{ property: 'Amount', direction: 'desc' }], limit: 500 });
        });
      },
      clearImport: async (databaseId: string) => {
        if (databaseId === seeded.databaseId) throw new Error('Cannot clear the main fixture');
        const record = await sql`select doc from ${sql(schema)}.documents where tbl = 'databases' and id = ${databaseId}`;
        if (record[0]?.doc.workspaceId !== seeded.workspaceId) throw new Error('Not a fixture database');
        await sql`delete from ${sql(schema)}.documents where doc->>'databaseId' = ${databaseId}`;
        await sql`delete from ${sql(schema)}.documents where tbl = 'databases' and id = ${databaseId}`;
      },
      close: async (keep = false) => { if (!keep) await sql.unsafe(`drop schema ${schema} cascade`); await sql.end(); },
    };
  } catch (error) { await sql.unsafe(`drop schema ${schema} cascade`); await sql.end(); throw error; }
}
