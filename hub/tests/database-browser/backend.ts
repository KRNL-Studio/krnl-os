// Loopback-only fixture. It runs the real engine, SQL, CRUD and live notices with a
// fixed synthetic identity. This module is bundled only by the benchmark scripts.
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { convexToJson } from 'convex/values';
import {
  configure,
  depsOf,
  newRoot,
  runMutation,
  runQuery,
  runAction,
  runHttp,
  writesOf,
} from '../../server/engine/runtime';
import { ddl } from '../../server/engine/sql';
import { compileDatabaseView } from '../../server/engine/databaseQuery';
import { appModules, moduleLoaders } from '../../server/modules';
import { dropSchema } from '../../server/testing';
import { seedDatabase, benchmarkProperties, benchmarkValues, importProperties } from '../../scripts/seed-databases';
import { displayValue } from '../../shared/databases';
import Papa from 'papaparse';

export async function fixture(options: { empty?: boolean; profile?: boolean } = {}) {
  const profile = options.profile ?? false;
  const url = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname))
    throw new Error('Benchmarks require loopback test Postgres');
  const sql = postgres(url, { prepare: false, max: 4, onnotice: () => {} });
  const schema = `db_bench_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  await sql.unsafe(ddl(schema));
  const notices: { topic: string; tables: string[] }[] = [];
  const identity = {
    issuer: 'test',
    subject: 'Benchmark',
    tokenIdentifier: 'test|Benchmark',
    name: options.empty ? 'Mira Kapoor' : 'Benchmark',
    email: 'benchmark@example.com',
  };
  const modules = moduleLoaders();
  configure({
    sql,
    schema,
    modules,
    topicSecret: 'local-benchmark-only',
    notify: async (_tx, topic, tables) => {
      notices.push({ topic, tables });
    },
  });
  const path = (udfPath: string) => ({ component: '', udfPath });
  const call = async (kind: string, udfPath: string, args: any) => {
    const root = newRoot(identity);
    const phases: Record<string, number> = {};
    if (profile)
      root.profile = (phase, ms) => {
        phases[phase] = (phases[phase] ?? 0) + ms;
      };
    const value =
      kind === 'query'
        ? await runQuery(root, path(udfPath), args)
        : kind === 'action'
          ? await runAction(root, path(udfPath), args)
          : await runMutation(root, path(udfPath), args);
    await Promise.allSettled(root.background);
    return {
      status: 'success',
      ...(profile ? { phases } : {}),
      value: convexToJson(value),
      ...(kind === 'query' ? { deps: await depsOf(root) } : { writes: await writesOf(root) }),
    };
  };
  try {
    const seeded = options.empty
      ? await (async () => {
          await call('mutation', 'users:ensure', {});
          const workspaceId = (await call('mutation', 'workspaces:create', { name: 'Northstar Studio' }))
            .value as string;
          const databaseId = (await call('mutation', 'databases:create', { workspaceId, name: 'Empty database' }))
            .value as string;
          return { workspaceId, databaseId, rows: 0, properties: 1 };
        })()
      : await seedDatabase(identity);
    await sql.unsafe(`analyze ${schema}.documents`);
    const workspace = (await call('query', 'workspaces:get', { workspaceId: seeded.workspaceId })).value;
    const key = (
      await call('mutation', 'keys:create', { workspaceId: seeded.workspaceId, label: 'Loopback benchmark' })
    ).value as { key: string };
    const router = (await appModules.http()).default as { lookup: (path: string, method: string) => [any] };
    const [handler] = router.lookup('/api/agent', 'POST');
    const agent = async (action: string, args: Record<string, unknown> = {}) => {
      const root = newRoot(null);
      const response = await runHttp(
        root,
        handler._handler ?? handler,
        new Request('http://127.0.0.1/api/agent', {
          method: 'POST',
          headers: { 'authorization': `Bearer ${key.key}`, 'content-type': 'application/json' },
          body: JSON.stringify({ agent: 'benchmark@test', action, args }),
        }),
      );
      await Promise.allSettled(root.background);
      const result = await response.json();
      if (!response.ok || result.error) throw new Error('Fixture agent HTTP request failed');
      return result.result;
    };
    await agent('checkin');
    notices.length = 0;
    const csv = Papa.unparse({
      fields: importProperties.map((p) => p.name),
      data: Array.from({ length: options.empty ? 0 : 10000 }, (_, i) => {
        const values = benchmarkValues(i);
        return importProperties.map((p) =>
          p.type === 'date' ? (values[p.id] as { start: string }).start : displayValue(values[p.id], p),
        );
      }),
    });
    return {
      ...seeded,
      schema,
      workspace,
      csv,
      notices,
      call,
      http: async (request: Request) => {
        const [handler] = router.lookup(new URL(request.url).pathname, request.method);
        if (!handler) throw new Error('No fixture HTTP route');
        const root = newRoot(null);
        const response = await runHttp(root, handler._handler ?? handler, request);
        await Promise.allSettled(root.background);
        return response;
      },
      explain: async () => {
        const request = {
          filters: { propertyId: 'amount', op: 'gte', value: 5000 },
          sorts: [
            { propertyId: 'n0', direction: 'desc' },
            { propertyId: 'n1', direction: 'asc' },
          ],
          groupBy: 'status',
          totals: { amount: 'sum' },
        };
        const compiled = compileDatabaseView(
          seeded.databaseId,
          benchmarkProperties,
          request as any,
          `${schema}.documents`,
        );
        const result = await sql.unsafe(`explain (analyze, format json) ${compiled.text}`, compiled.values as never[]);
        return result[0]['QUERY PLAN'][0]['Execution Time'] as number;
      },
      explainSearch: async () => {
        const compiled = compileDatabaseView(
          seeded.databaseId,
          benchmarkProperties,
          { search: 'Lead', nested: true },
          `${schema}.documents`,
        );
        const result = await sql.unsafe(
          `explain (analyze, buffers, format json) ${compiled.text}`,
          compiled.values as never[],
        );
        return result[0]['QUERY PLAN'][0];
      },
      agentQuery: () =>
        agent('db_query', {
          database: seeded.databaseId,
          sorts: [{ property: 'Amount', direction: 'desc' }],
          limit: 500,
        }),
      clearImport: async (databaseId: string) => {
        if (databaseId === seeded.databaseId) throw new Error('Cannot clear the main fixture');
        const record =
          await sql`select doc from ${sql(schema)}.documents where tbl = 'databases' and id = ${databaseId}`;
        if (record[0]?.doc.workspaceId !== seeded.workspaceId) throw new Error('Not a fixture database');
        await sql`delete from ${sql(schema)}.documents where doc->>'databaseId' = ${databaseId}`;
        await sql`delete from ${sql(schema)}.documents where tbl = 'databases' and id = ${databaseId}`;
        await sql.unsafe(`vacuum (analyze) ${schema}.documents`);
      },
      verifyImportUndo: async (databaseId: string, batchId: string, undoId: string) => {
        const database = (await call('query', 'databases:get', { databaseId })).value as any;
        const counts =
          await sql`select count(*) filter (where doc->'archived' = 'false'::jsonb)::int as active, count(*)::int as total from ${sql(schema)}.documents where tbl = 'databaseRows' and doc->>'databaseId' = ${databaseId}`;
        const history =
          await sql`select count(*)::int as total, count(*) filter (where doc->>'kind' = 'created' and doc->>'undoneBy' = ${undoId})::int as undone from ${sql(schema)}.documents where tbl = 'databaseChanges' and doc->>'databaseId' = ${databaseId} and doc->>'batchId' = ${batchId}`;
        if (
          database.database.rowCount !== 0 ||
          counts[0].active !== 0 ||
          counts[0].total !== 10000 ||
          history[0].total !== 10000 ||
          history[0].undone !== 10000
        )
          throw new Error('10k import undo lost rows, history, counts or conflict correctness');
        return { rows: counts[0], history: history[0], rowCount: database.database.rowCount };
      },
      close: async (keep = false) => {
        try {
          if (!keep) await dropSchema(sql, schema);
        } finally {
          await sql.end();
        }
      },
    };
  } catch (error) {
    await dropSchema(sql, schema);
    await sql.end();
    throw error;
  }
}
