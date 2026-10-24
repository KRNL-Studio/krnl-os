// KOB-50. A session-level `set default_transaction_read_only = on`, sent through Supabase's
// transaction pooler, stayed on the app's only pooled connection and every write failed for 100
// seconds. These tests carry that setting on the connection the engine uses and check that writes
// still commit, because the engine begins every write transaction `read write`.
import { randomUUID } from 'node:crypto';
import { actionGeneric } from 'convex/server';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { api, internal } from '../../convex/_generated/api';
import { fileStorage } from '../files';
import { moduleLoaders } from '../modules';
import {
  cleanupWriteReceipts,
  configure,
  newRoot,
  pathOf,
  purgeJobs,
  recordUpload,
  recoverJobs,
  runAction,
  runDueJobs,
  runInlineMutation,
  runMutation,
  runQuery,
  type Identity,
} from './runtime';
import { ddl } from './sql';

const DB = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const secret = 'read-write-test-secret';
const schema = `rw_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
const rohit: Identity = {
  issuer: 'test',
  subject: 'Rohit',
  tokenIdentifier: 'test|Rohit',
  name: 'Rohit',
  email: 'rohit@example.com',
};

// The engine's connection: one connection, so the setting cannot miss it.
const leaked = postgres(DB, { max: 1, onnotice: () => {}, prepare: false });
// A second client for setting up and for looking at what the first one committed.
const other = postgres(DB, { max: 1, onnotice: () => {}, prepare: false });

// Actions the app does not have: one that schedules work and one that deletes a stored file, both
// outside any transaction, as an action does.
const probe = {
  later: actionGeneric({
    handler: async (ctx: any, a: { userId: string }) => {
      await ctx.scheduler.runAfter(0, internal.history.clearBatch, a);
    },
  }),
  drop: actionGeneric({
    handler: async (ctx: any, a: { storageId: string }) => {
      await ctx.storage.delete(a.storageId);
    },
  }),
};

const act = async (udfPath: string, args: Record<string, unknown>) => {
  const root = newRoot(rohit);
  await runAction(root, { component: '', udfPath }, args);
  await Promise.allSettled(root.background);
};

let workspaceId: string;
let userId: string;

beforeAll(async () => {
  await other.unsafe(ddl(schema));
  const modules = moduleLoaders();
  const base = modules[''];
  modules[''] = (path) => (path === 'probe' ? Promise.resolve(probe) : base(path));
  const engine = (sql: typeof leaked) =>
    configure({
      sql,
      schema,
      modules,
      topicSecret: secret,
      storage: fileStorage(sql, schema, secret),
      notify: async () => {},
    });
  // A user and a workspace to work in, made on the clean connection so each test fails or passes on its own.
  engine(other);
  userId = await runMutation(newRoot(rohit), pathOf(api.users.ensure), {});
  workspaceId = await runMutation(newRoot(rohit), pathOf(api.workspaces.create), { name: 'KRNL' });
  await leaked.unsafe('set default_transaction_read_only = on');
  engine(leaked);
});
afterAll(async () => {
  await other.unsafe(`drop schema if exists ${schema} cascade`);
  await leaked.end();
  await other.end();
});

test('the connection really refuses writes unless a transaction says read write', async () => {
  expect((await leaked.unsafe('show default_transaction_read_only'))[0].default_transaction_read_only).toBe('on');
  await expect(leaked.begin((tx) => tx.unsafe('create temp table leak_probe (x int)'))).rejects.toThrow(
    /read-only transaction/,
  );
  await leaked.begin('read write', (tx) => tx.unsafe('create temp table leak_probe (x int)'));
});

test('a mutation commits on a connection with default_transaction_read_only on', async () => {
  const project = await runMutation(newRoot(rohit), pathOf(api.projects.create), {
    workspaceId,
    name: 'Written under the leak',
  });
  // Read back on another connection: the write committed, it was not just visible inside its own transaction.
  const saved = await other.unsafe(`select doc->>'name' as name from ${schema}.documents where id = $1`, [project]);
  expect(saved).toEqual([{ name: 'Written under the leak' }]);
  // Queries still run on the same connection.
  const seen = await runQuery(newRoot(rohit), pathOf(api.workspaces.get), { workspaceId });
  expect(seen?.projects.map((p: { project: { name: string } }) => p.project.name)).toContain('Written under the leak');
});

test('a mutation that calls another mutation commits too', async () => {
  const project = await runInlineMutation(newRoot(rohit), (ctx) =>
    ctx.runMutation(api.projects.create, { workspaceId, name: 'Inner' }),
  );
  expect(await other.unsafe(`select 1 from ${schema}.documents where id = $1`, [project])).toHaveLength(1);
});

test('work scheduled from an action is stored, claimed and run', async () => {
  await act('probe:later', { userId });
  const jobs = await other.unsafe(
    `select doc->'state'->>'kind' as state from ${schema}.documents where tbl = '_scheduled_functions'`,
  );
  expect(jobs).toEqual([{ state: 'success' }]);
});

test('the scheduler sweep, job cleanup and receipt cleanup can write', async () => {
  const job = async (state: Record<string, unknown>, scheduledTime: number) => {
    const id = `job_${randomUUID().replaceAll('-', '')}`;
    const doc = { name: 'history:clearBatch', component: '', args: [{ userId }], scheduledTime, state };
    await other.unsafe(
      `insert into ${schema}.documents (id, tbl, creation_time, doc) values ($1, '_scheduled_functions', $2, $3::text::jsonb)`,
      [id, Date.now(), JSON.stringify(doc)],
    );
    return id;
  };
  const stateOf = async (id: string) =>
    (await other.unsafe(`select doc->'state'->>'kind' as state from ${schema}.documents where id = $1`, [id]))[0]
      ?.state;
  const due = await job({ kind: 'pending' }, Date.now() - 1000);
  const dead = await job({ kind: 'inProgress', leaseUntil: Date.now() - 1000 }, Date.now() - 60_000);
  const old = await job({ kind: 'success' }, Date.now() - 30 * 24 * 60 * 60_000);
  await runDueJobs();
  expect(await stateOf(due)).toBe('success');
  expect(await stateOf(dead)).toBe('success'); // interrupted, then run again
  expect(await stateOf(old)).toBeUndefined(); // purged
  await expect(recoverJobs()).resolves.toBe(0);
  await expect(purgeJobs()).resolves.toBe(0);
  await expect(cleanupWriteReceipts(leaked, schema)).resolves.toBe(0);
});

test('deleting a stored file outside a transaction commits the metadata and the bytes together', async () => {
  const storageId = await runInlineMutation(newRoot(rohit), () =>
    recordUpload({
      path: randomUUID(),
      store: 'postgres',
      key: randomUUID(),
      workspaceId,
      owner: 'Rohit',
      size: 0,
      sha256: '',
      contentType: null,
    }),
  );
  expect(await other.unsafe(`select 1 from ${schema}.documents where id = $1`, [storageId])).toHaveLength(1);
  await act('probe:drop', { storageId });
  expect(await other.unsafe(`select 1 from ${schema}.documents where id = $1`, [storageId])).toHaveLength(0);
});
