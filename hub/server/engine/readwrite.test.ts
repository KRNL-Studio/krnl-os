// KOB-50. A session-level `set default_transaction_read_only = on`, sent through Supabase's
// transaction pooler, stayed on the app's only pooled connection and every write failed for 100
// seconds. These tests carry that setting on the connection the engine uses and check that writes
// still commit, because the engine begins every write transaction `read write`.
// KOB-58 extends this to the writes outside the engine: uploads, stored bytes, the rate limit and the sweeps.
import { createHash, randomUUID } from 'node:crypto';
import { actionGeneric } from 'convex/server';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { api, internal } from '../../convex/_generated/api';
import { createBlobs } from '../blobs';
import { startFakeR2 } from '../fake-r2';
import { cleanupExpiredUploads, fileStorage, handleAttachment, handleUpload, ORPHAN_AFTER_MS, sweepFiles } from '../files';
import { moduleLoaders } from '../modules';
import { purgeRpcCalls, takeRpcCalls } from '../rpcLimit';
import { dropSchema } from '../testing';
import {
  cleanupWriteReceipts,
  configure,
  copyStoredFile,
  databaseRowsFor,
  depsOf,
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
  runStorageMutation,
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
type Notify = NonNullable<Parameters<typeof configure>[0]['notify']>;
let engine: (sql: typeof leaked, notify?: Notify) => void;

beforeAll(async () => {
  await other.unsafe(ddl(schema));
  const modules = moduleLoaders();
  const base = modules[''];
  modules[''] = (path) => (path === 'probe' ? Promise.resolve(probe) : base(path));
  engine = (sql, notify = async () => {}) =>
    configure({
      sql,
      schema,
      modules,
      topicSecret: secret,
      storage: fileStorage(sql, schema, secret),
      notify,
    });
  // A user and a workspace to work in, made on the clean connection so each test fails or passes on its own.
  engine(other);
  userId = await runMutation(newRoot(rohit), pathOf(api.users.ensure), {});
  workspaceId = await runMutation(newRoot(rohit), pathOf(api.workspaces.create), { name: 'KRNL' });
  await leaked.unsafe('set default_transaction_read_only = on');
  engine(leaked);
});
afterAll(async () => {
  await dropSchema(other, schema);
  await leaked.end();
  await other.end();
});

test('issue rank maintenance wakes the board without naming a restricted folder', async () => {
  const projectId = await runMutation(newRoot(rohit), pathOf(api.projects.create), { workspaceId, name: 'Rank topics' });
  const folderId = await runMutation(newRoot(rohit), pathOf(api.folders.create), { projectId, name: 'Restricted' });
  const { id } = await runMutation(newRoot(rohit), pathOf(api.issues.create), { projectId, folderId, title: 'Card' });
  const root = newRoot(rohit);
  await runInlineMutation(root, (ctx) => ctx.db.patch('issues', id, { rank: 4096 }));
  expect([...root.writes.keys()].sort()).toEqual([`id:${projectId}`, `ws:${workspaceId}`].sort());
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

test('the Realtime notices a mutation sends after it commits are written too', async () => {
  // Production delivers a notice with atlas_private.announce_private, which inserts into realtime.messages and, like
  // realtime.send, only warns when the insert fails. Under the leak every notice was dropped without an error, and
  // runners and open pages stopped hearing of changes (29 Oct). The stand-in inserts the same way.
  await other.unsafe(`create table ${schema}.notices (topic text, payload jsonb)`);
  engine(leaked, async (tx, topic, tables) => {
    await tx.unsafe(`insert into ${schema}.notices (topic, payload) values ($1, $2::text::jsonb)`, [topic, JSON.stringify({ tables })]);
  });
  try {
    await runMutation(newRoot(rohit), pathOf(api.projects.create), { workspaceId, name: 'Announced under the leak' });
    const notices = await other.unsafe(`select payload->'tables' as tables from ${schema}.notices`);
    expect(notices.flatMap((n) => n.tables)).toContain('projects');
  } finally {
    engine(leaked);
  }
});

test('a mutation that calls another mutation commits too', async () => {
  const project = await runInlineMutation(newRoot(rohit), (ctx) =>
    ctx.runMutation(api.projects.create, { workspaceId, name: 'Inner' }),
  );
  expect(await other.unsafe(`select 1 from ${schema}.documents where id = $1`, [project])).toHaveLength(1);
});

test('database row IDs are looked up in creation order with ties broken by ID', async () => {
  const databaseId = 'row-lookup-test';
  await other.unsafe(
    `insert into ${schema}.documents (id, tbl, creation_time, doc) values
      ('lookup_a', 'databaseRows', 2, $1::text::jsonb),
      ('lookup_c', 'databaseRows', 1, $1::text::jsonb),
      ('lookup_b', 'databaseRows', 1, $1::text::jsonb)`,
    [JSON.stringify({ databaseId, archived: false })],
  );
  const ids = await runStorageMutation(newRoot(null), async (_ctx, tx) => {
    // With a sequential scan the old lookup returns physical insertion order.
    await tx.unsafe('set local enable_indexscan = off; set local enable_bitmapscan = off');
    const rows = await databaseRowsFor(databaseId, [], { rowIds: ['lookup_c', 'lookup_a', 'lookup_b'] });
    return rows.map((row) => row._id);
  });
  expect(ids).toEqual(['lookup_b', 'lookup_c', 'lookup_a']);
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

// KOB-58. Writes outside the engine, run while the engine's connection carries the leaked setting.
const bytesOf = async (storageId: string) => {
  const rows = await other.unsafe(
    `select f.content from ${schema}.documents d join ${schema}.files f on f.id = d.doc->>'key' where d.id = $1`,
    [storageId],
  );
  return rows[0] ? Buffer.from(rows[0].content) : null;
};

/** An upload through the public endpoint, on the leaked connection. */
async function uploadOnLeak(bytes: Buffer): Promise<string> {
  const url = await fileStorage(other, schema, secret).uploadUrl({ target: 'doc', owner: 'Rohit', workspace: workspaceId });
  const res = await handleUpload(leaked, schema, secret, new Request(url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: new Uint8Array(bytes) }));
  expect(res.status).toBe(200);
  return ((await res.json()) as { storageId: string }).storageId;
}

test('an upload is stored on the leaked connection, nonce and bytes', async () => {
  const storageId = await uploadOnLeak(Buffer.from('written under the leak'));
  expect(await bytesOf(storageId)).toEqual(Buffer.from('written under the leak'));
});

/** A stored file written on the clean connection, so a test of one write does not depend on another. */
async function seedOnClean(bytes: Buffer): Promise<string> {
  const key = randomUUID();
  const storageId = randomUUID();
  await other.unsafe(`insert into ${schema}.files (id, content, content_type, size) values ($1, $2, 'text/plain', $3)`, [key, bytes, bytes.length]);
  await other.unsafe(
    `insert into ${schema}.documents (id, tbl, creation_time, doc) values ($1, '_storage', $2, $3::text::jsonb)`,
    [storageId, Date.now(), JSON.stringify({ path: key, store: 'postgres', key, workspaceId, owner: 'Rohit', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('base64'), contentType: 'text/plain' })],
  );
  return storageId;
}

test('a stored file is copied on the leaked connection', async () => {
  const storageId = await seedOnClean(Buffer.from('copied under the leak'));
  const copy = await runInlineMutation(newRoot(rohit), () => copyStoredFile(storageId, { workspaceId, owner: userId }));
  expect(await bytesOf(copy)).toEqual(Buffer.from('copied under the leak'));
});

test('stored bytes are deleted on the leaked connection', async () => {
  const key = randomUUID();
  await other.unsafe(`insert into ${schema}.files (id, content, content_type, size) values ($1, $2, 'text/plain', 3)`, [key, Buffer.from('abc')]);
  await createBlobs(leaked, schema, null).driver('postgres').remove(key);
  expect(await other.unsafe(`select 1 from ${schema}.files where id = $1`, [key])).toHaveLength(0);
});

test('an attachment upload starts on the leaked connection', async () => {
  const docId = await runMutation(newRoot(rohit), pathOf(api.docs.create), { workspaceId, title: 'Notes' });
  const bytes = Buffer.from('hello');
  const start = await handleAttachment(
    new Request('https://krnl.test/api/attachments/start', {
      method: 'POST',
      body: JSON.stringify({ docId, name: 'hello.txt', contentType: 'text/plain', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }),
    }),
    { sql: leaked, schema, secret, authenticate: async () => ({ identity: rohit }) },
  );
  expect(start?.status).toBe(200);
  const { uploadId } = (await start!.json()) as { uploadId: string };
  expect(await other.unsafe(`select 1 from ${schema}.file_uploads where id = $1`, [uploadId])).toHaveLength(1);
});

test('the rate limit keeps counting on the leaked connection, and its purge runs', async () => {
  const caller = `u:${randomUUID()}`;
  const now = Date.now();
  const allowed: boolean[] = [];
  for (let i = 0; i < 3; i++) allowed.push((await takeRpcCalls(leaked, schema, caller, 1, now, 2)).ok);
  expect(allowed).toEqual([true, true, false]);
  const stale = `${caller}:stale`;
  await takeRpcCalls(leaked, schema, stale, 1, now - 3 * 60 * 60_000, 2);
  await purgeRpcCalls(leaked, schema, now);
  expect(await other.unsafe(`select 1 from ${schema}.rpc_calls where caller = $1`, [stale])).toHaveLength(0);
  expect(await other.unsafe(`select 1 from ${schema}.rpc_calls where caller = $1`, [caller])).toHaveLength(1);
});

test('expired uploads are cleared, and the file sweep releases an unclaimed file, on the leaked connection', async () => {
  await expect(cleanupExpiredUploads(leaked, schema)).resolves.toBeUndefined();
  // Unclaimed for longer than the orphan window, so the sweep's serializable transaction has to run.
  const stale = await seedOnClean(Buffer.from('unclaimed'));
  await other.unsafe(`update ${schema}.documents set creation_time = $2 where id = $1`, [stale, Date.now() - ORPHAN_AFTER_MS - 60_000]);
  await expect(sweepFiles(leaked, schema, createBlobs(leaked, schema, null))).resolves.toMatchObject({ released: 1 });
  expect(await other.unsafe(`select 1 from ${schema}.documents where id = $1`, [stale])).toHaveLength(0);
});

test('an upload to R2 notes its bytes, then stores them, on a pool that defaults to read only', async () => {
  const fake = await startFakeR2('krnl-readwrite');
  // Every connection in this pool starts read only, and it has more than one, as the R2 path needs: the note goes on its own connection.
  const pool = postgres(DB, { max: 3, onnotice: () => {}, prepare: false, connection: { default_transaction_read_only: true } });
  try {
    expect((await pool.unsafe('show default_transaction_read_only'))[0].default_transaction_read_only).toBe('on');
    const blobs = createBlobs(pool, schema, { endpoint: fake.endpoint, bucket: fake.bucket, ...fake.credentials });
    const url = await fileStorage(other, schema, secret, blobs).uploadUrl({ target: 'doc', owner: 'Rohit', workspace: workspaceId });
    const res = await handleUpload(pool, schema, secret, new Request(url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: new Uint8Array(Buffer.from('to R2')) }), blobs);
    expect(res.status).toBe(200);
    const { storageId } = (await res.json()) as { storageId: string };
    const [{ key }] = await other.unsafe(`select doc->>'key' as key from ${schema}.documents where id = $1`, [storageId]);
    expect(fake.objects.get(key)?.body.toString()).toBe('to R2');
    expect(await other.unsafe(`select 1 from ${schema}.file_blobs where object_key = $1`, [key])).toHaveLength(1);
  } finally {
    await pool.end();
    await fake.close();
  }
});

test.each(['checking', 'writing'] as const)('recovering an interrupted import while %s ends the import and retains its batch', async (status) => {
  const own = newRoot(rohit);
  const databaseId = await runMutation(own, pathOf(api.databases.create), {
    workspaceId, name: 'Interrupted import', properties: [{ id: 'title', name: 'Name', type: 'title' }],
  });
  const batchId = 'interrupted-import';
  const importId = await runMutation(own, pathOf(api.databaseImports.start), {
    databaseId, batchId, total: 2, columns: ['title'], newProperties: [],
  });
  for (const [offset, title] of ['First row', 'Second row'].entries())
    await runMutation(own, pathOf(api.databaseImports.addChunk), { importId, offset, records: [[title]] });
  await runInlineMutation(own, (ctx) => ctx.db.patch('databaseImports', importId, { status: 'checking' }));
  if (status === 'writing')
    for (let i = 0; i < 3; i++)
      await runMutation(newRoot(null), pathOf(internal.databaseImports.process), { importId });
  const interrupted = {
    name: 'databaseImports:work', component: '', args: [{ importId }],
    scheduledTime: Date.now() - 5000, state: { kind: 'inProgress', leaseUntil: Date.now() - 1000 },
  };
  const id = `job_${randomUUID().replaceAll('-', '')}`;
  await other.unsafe(
    `insert into ${schema}.documents (id, tbl, creation_time, doc) values ($1, '_scheduled_functions', $2, $3::text::jsonb)`,
    [id, Date.now(), JSON.stringify(interrupted)],
  );
  expect(await recoverJobs()).toBe(1);
  const [job] = await other.unsafe(`select doc->'state'->>'kind' as status from ${schema}.documents where id = $1`, [id]);
  expect(job.status).toBe('failed');
  const added = status === 'writing' ? 1 : 0;
  const importJob = await runQuery(own, pathOf(api.databaseImports.latest), { databaseId });
  expect(importJob).toMatchObject({
    status: 'failed', batchId, added,
    message: status === 'writing'
      ? 'The import stopped before it finished. 1 rows were already added; Undo removes them.'
      : 'The import stopped before it finished.',
  });
  expect((await other.unsafe(`select 1 from ${schema}.documents where tbl = 'databaseImportChunks' and doc->>'importId' = $1`, [importId]))).toHaveLength(0);
  if (added)
    expect(await runMutation(own, pathOf(api.databases.undo), { databaseId, batchId, undoId: 'undo-interrupted' }))
      .toMatchObject({ restored: 1, conflicts: 0 });
});

test.each([false, true])('recovery leaves the import and chunks with its successor after a committed handoff (tracked: %s)', async (tracked) => {
  const own = newRoot(rohit);
  const databaseId = await runMutation(own, pathOf(api.databases.create), {
    workspaceId, name: 'Import handoff', properties: [{ id: 'title', name: 'Name', type: 'title' }],
  });
  const importId = await runMutation(own, pathOf(api.databaseImports.start), {
    databaseId, batchId: 'handoff', total: 2, columns: ['title'], newProperties: [],
  });
  for (const [offset, title] of ['First row', 'Second row'].entries())
    await runMutation(own, pathOf(api.databaseImports.addChunk), { importId, offset, records: [[title]] });
  await runInlineMutation(own, (ctx) => ctx.db.patch('databaseImports', importId, { status: 'checking' }));
  for (let i = 0; i < 3; i++)
    await runMutation(newRoot(null), pathOf(internal.databaseImports.process), { importId });
  const { newId } = await import('./ids');
  const predecessor = newId(20002);
  const successor = newId(20002);
  const time = Date.now();
  for (const [id, created, state] of [
    [predecessor, time - 5_000, { kind: 'inProgress', leaseUntil: time - 1_000 }],
    [successor, time, { kind: 'pending' }],
  ] as const) {
    const doc = { name: 'databaseImports:work', component: '', args: [{ importId }], scheduledTime: created, state };
    await other.unsafe(
      `insert into ${schema}.documents (id, tbl, creation_time, doc) values ($1, '_scheduled_functions', $2, $3::text::jsonb)`,
      [id, created, JSON.stringify(doc)],
    );
  }
  if (tracked) await other.unsafe(`update ${schema}.documents set doc = doc || jsonb_build_object('workerId', $2::text) where id = $1`,
    [importId, successor]);
  expect(await recoverJobs()).toBe(1);
  expect(await runQuery(own, pathOf(api.databaseImports.get), { importId })).toMatchObject({ status: 'writing', added: 1 });
  const old = newRoot(null);
  old.scheduledFunctionId = predecessor;
  expect(await runMutation(old, pathOf(internal.databaseImports.process), { importId })).toEqual({ finished: true });
  expect(await runDueJobs()).toBeGreaterThan(0);
  expect(await runQuery(own, pathOf(api.databaseImports.get), { importId })).toMatchObject({ status: 'done', added: 2 });
});

test('live dependencies are ordered by scope and table name', async () => {
  const root = newRoot(null);
  root.reads.set('ws:z', new Set(['runs', 'apiKeys']));
  root.reads.set('global', new Set(['workspaces']));
  root.reads.set('ws:a', new Set(['messages', 'channels']));
  const deps = await depsOf(root);
  expect(deps.map(({ topic }) => topic.split('-').slice(0, 2).join('-'))).toEqual(['atlas-g', 'atlas-wa', 'atlas-wz']);
  expect(deps.map(({ tables }) => tables)).toEqual([['workspaces'], ['channels', 'messages'], ['apiKeys', 'runs']]);
});
