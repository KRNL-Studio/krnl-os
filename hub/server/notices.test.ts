// Change notices go out after the mutation commits, outside its transaction. Since KOB-132 they go in one of their
// own, opened read write, so a connection left read only cannot drop them.
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, expect, test, vi } from 'vitest';
import { configure, newRoot, runInlineMutation, type Tx } from './engine/runtime';
import { ddl } from './engine/sql';
import { moduleLoaders } from './modules';

const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres', { max: 4, prepare: false, onnotice: () => {} });
const schema = `n_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
afterAll(async () => {
  await sql.unsafe(`drop schema if exists ${schema} cascade`);
  await sql.end();
});

test("a notice is sent once the change is committed, outside the mutation's transaction, and one that fails does not undo the change", async () => {
  await sql.unsafe(ddl(schema));
  const seen: { committed: boolean; topic: string }[] = [];
  configure({
    sql,
    modules: moduleLoaders(),
    topicSecret: 'notices-test',
    schema,
    notify: async (_db: Tx, topic: string) => {
      // Another connection sees the change only once the mutation's transaction has committed.
      const [{ n }] = await sql.unsafe(`select count(*)::int as n from ${schema}.documents where tbl = 'users'`);
      seen.push({ committed: n === 1, topic });
      throw new Error('Realtime is down');
    },
  });
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await runInlineMutation(newRoot(null), (ctx) => ctx.db.insert('users', { tokenIdentifier: 'test|Ana', name: 'Ana' }));
  } finally {
    quiet.mockRestore();
  }
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.every((s) => s.committed)).toBe(true);
  const [{ n }] = await sql.unsafe(`select count(*)::int as n from ${schema}.documents where tbl = 'users'`);
  expect(n).toBe(1);
});
