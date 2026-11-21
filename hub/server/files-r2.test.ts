// File storage on R2 (against the in-process fake, and the local test Postgres for metadata):
// uploads and ranged downloads, single-use links, the workspace quota, the orphan sweep, deletion,
// and the Postgres-to-R2 migration (dry run, idempotency, verified purge).
import { createHash, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type { Id } from '../convex/_generated/dataModel';
import { configure, newRoot, runMutation, runStorageMutation, type Identity, type StorageContext } from './engine/runtime';
import { ddl } from './engine/sql';
import { newId } from './engine/ids';
import { createBlobs, r2ConfigFromEnv, blobsFromEnv, ceilingFromEnv, noteBlob, storedFileOf, STORAGE_CEILING_BYTES, STORAGE_FULL, type Blobs, type Db } from './blobs';
import { fileStorage, byteRange, handleAttachment, handleUpload, serveFile, sweepFiles, ATTACHMENT_CHUNK_BYTES, ORPHAN_AFTER_MS } from './files';
import { migrateFilesToR2, purgePostgres } from './files-migrate';
import { moduleLoaders } from './modules';
import { startFakeR2, type FakeR2 } from './fake-r2';

const DB = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const secret = 'r2-files-test-secret';
const identity = (subject: string): Identity => ({ issuer: 'test', subject, tokenIdentifier: `test|${subject}` });
const owner = identity('owner');
const hex = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const MB = 1024 * 1024;

let sql: postgres.Sql<Record<string, never>>; let schema: string; let fake: FakeR2;
let ws: Id<'workspaces'>; let docId: Id<'docs'>; let ownerId: Id<'members'>;
let blobs: Blobs;
const pathOf = (url: string) => decodeURIComponent(new URL(url).pathname.split('/').at(-1)!);
const edit = (fn: Parameters<typeof runStorageMutation>[1]) => runStorageMutation(newRoot(owner), fn);
const storeDoc = async (storageId: string) => ((await sql.unsafe(`select doc from ${schema}.documents where id = $1`, [storageId])) as unknown as { doc: Record<string, any> }[])[0].doc;
const count = async (q: string) => Number((await sql.unsafe(q))[0].count);

/** The engine and the file layer on `quotaBytes` of R2 (or Postgres when `r2` is false). */
function useBlobs(quotaBytes = 1000, r2 = true, more: { ceilingBytes?: number; totalTtlMs?: number } = {}): Blobs {
  blobs = createBlobs(sql, schema, r2 ? { endpoint: fake.endpoint, bucket: fake.bucket, ...fake.credentials } : null, { quotaBytes, ...more });
  configure({ sql, schema, modules: modulesFor(), topicSecret: secret, storage: fileStorage(sql, schema, secret, blobs), notify: async () => {} });
  return blobs;
}
function modulesFor() {
  const modules = moduleLoaders(); const base = modules[''];
  modules[''] = (path) => (path === 'filesAccess' ? import('../convex/filesAccess') : base(path));
  return modules;
}

beforeAll(async () => {
  if (!/127\.0\.0\.1|localhost/.test(DB)) throw new Error('File tests require isolated local Postgres');
  sql = postgres(DB, { max: 6, onnotice: () => {}, prepare: false });
  process.env.ATLAS_PUBLIC_URL = 'https://atlas.test';
  fake = await startFakeR2('atlas-files-test');
});
beforeEach(async () => {
  schema = `r2_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  await sql.unsafe(ddl(schema));
  fake.objects.clear();
  useBlobs();
  await edit(async (ctx) => {
    const user = await ctx.db.insert('users', { tokenIdentifier: owner.tokenIdentifier, name: 'Owner' });
    ws = await ctx.db.insert('workspaces', { name: 'Quota', color: 'blue', createdBy: user });
    ownerId = await ctx.db.insert('members', { workspaceId: ws, userId: user, kind: 'human', name: 'Owner', role: 'owner' });
    docId = await ctx.db.insert('docs', { workspaceId: ws, title: 'Source', markdown: '', createdBy: ownerId, updatedBy: ownerId, updatedAt: Date.now(), archived: false });
    return null;
  });
});
afterEach(async () => { await sql.unsafe(`drop schema ${schema} cascade`); });
afterAll(async () => { await sql.end(); await fake.close(); });

// The HTTP surface, with the same dependencies the handler gives it.
const deps = () => ({
  sql, schema, secret, blobs,
  authenticate: async (req: Request): Promise<StorageContext | null> => (req.headers.get('authorization') === 'Bearer owner' ? { identity: owner } : null),
});
async function att(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await handleAttachment(new Request(`https://atlas.test${path}`, { ...init, headers: { authorization: 'Bearer owner', ...(init.headers as Record<string, string>) } }), deps());
  if (!res) throw new Error(`no attachment route for ${path}`);
  return res;
}
const legacyUpload = (target: string, bytes: Buffer | Uint8Array) => {
  return (async () => {
    const url = await fileStorage(sql, schema, secret, blobs).uploadUrl({ target, owner: String(ownerId), workspace: String(ws) });
    return handleUpload(sql, schema, secret, new Request(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(bytes) }), blobs);
  })();
};
/** The chunked attachment flow, as the browser runs it. */
async function attach(bytes: Buffer, name = 'notes.bin') {
  const start = await att('/api/attachments/start', { method: 'POST', body: JSON.stringify({ docId, name, contentType: 'application/octet-stream', size: bytes.length, sha256: hex(bytes) }) });
  expect(start.status).toBe(200);
  const session = (await start.json()) as { uploadId: string; uploadKey: string; chunkBytes: number };
  for (let index = 0, offset = 0; offset < bytes.length; index++, offset += session.chunkBytes) {
    const part = bytes.subarray(offset, offset + session.chunkBytes);
    const res = await att(`/api/attachments/${session.uploadId}/chunk/${index}`, { method: 'PUT', headers: { 'x-atlas-upload-key': session.uploadKey }, body: new Uint8Array(part) });
    expect(res.status).toBe(200);
  }
  const done = await att(`/api/attachments/${session.uploadId}/finish`, { method: 'POST', headers: { 'x-atlas-upload-key': session.uploadKey } });
  expect(done.status).toBe(200);
  return (await done.json()) as { storageId: string; url: string; size: number; name: string };
}
const download = (url: string, range?: string) => serveFile(sql, schema, pathOf(url), new Request(url, { headers: range ? { range } : {} }), secret, blobs);
/** Age a file's metadata past the orphan window. */
const age = (storageId: string) => sql.unsafe(`update ${schema}.documents set creation_time = $2 where id = $1`, [storageId, Date.now() - ORPHAN_AFTER_MS - 60_000]);
const sweep = () => sweepFiles(sql, schema, blobs);

const copyTo = (docId: Id<'docs'>, args: Record<string, unknown>, batch = false) =>
  runMutation(newRoot(owner), { component: '', udfPath: batch ? 'filesAccess:copyBatch' : 'filesAccess:copy' }, { docId, ...args });
const destination = () => edit(ctx => ctx.db.insert('docs', {
  workspaceId: ws, title: 'Destination', markdown: '', createdBy: ownerId, updatedBy: ownerId, updatedAt: Date.now(), archived: false,
})) as Promise<Id<'docs'>>;
const seedAttachments = (to: Id<'docs'>, count: number) => edit(async ctx => {
  for (let i = 0; i < count; i++) await ctx.db.insert('docMedia', {
    docId: to, workspaceId: ws, storageId: newId(540), createdBy: ownerId, name: 'Existing', size: 1, contentType: 'image/png',
  });
  return null;
});

test('paste checks the source size and destination capacity before sending any object writes', async () => {
  useBlobs(300 * MB);
  const file = await attach(Buffer.from('image'));
  const to = await destination();
  const writes = fake.requests.PUT;
  const intents = () => count(`select count(*) from ${schema}.file_blobs`);
  const before = await intents();
  await sql.unsafe(`update ${schema}.documents set doc = doc || '{"size":104857601}' where id = $1`, [file.storageId]);
  await expect(copyTo(to, { storageId: file.storageId })).rejects.toMatchObject({ data: { code: 'bad_request', message: 'No valid recent upload' } });
  expect(fake.requests.PUT).toBe(writes);
  await sql.unsafe(`update ${schema}.documents set doc = doc || '{"size":5}' where id = $1`, [file.storageId]);
  await seedAttachments(to, 500);
  await expect(copyTo(to, { storageId: file.storageId })).rejects.toMatchObject({ data: { code: 'bad_request', message: 'Document has too many attachments' } });
  expect(fake.requests.PUT).toBe(writes);
  expect(await intents()).toBe(before);
});

test('a paste of two images into one remaining slot leaves attachments and bytes untouched', async () => {
  const first = await attach(Buffer.from('first'));
  const second = await attach(Buffer.from('second'));
  const to = await destination();
  await seedAttachments(to, 499);
  const writes = fake.requests.PUT;
  const storageIds = [first.storageId, second.storageId];
  await expect(copyTo(to, { storageIds }, true)).rejects.toMatchObject({ data: { code: 'bad_request', message: 'Document has too many attachments' } });
  expect(fake.requests.PUT).toBe(writes);
  await expect(copyTo(to, { storageIds: Array<string>(21).fill(first.storageId) }, true)).rejects.toMatchObject({ data: { code: 'bad_request' } });
  const [copied] = await copyTo(to, { storageIds: [first.storageId] }, true);
  expect(copied).not.toBe(first.storageId);
  expect(fake.requests.PUT).toBe(writes + 1);
});

test('a batch checks all source bytes before the first copy and returns copies in input order', async () => {
  const first = await attach(Buffer.from('first'));
  const second = await attach(Buffer.from('second'));
  const to = await destination();
  const { key } = await storeDoc(second.storageId);
  const object = fake.objects.get(key)!;
  fake.objects.delete(key);
  const writes = fake.requests.PUT;
  const storageIds = [first.storageId, second.storageId, first.storageId];
  await expect(copyTo(to, { storageIds }, true)).rejects.toMatchObject({ data: { code: 'not_found', message: 'That file is no longer stored' } });
  expect(fake.requests.PUT).toBe(writes);
  fake.objects.set(key, object);
  const [one, two, again] = await copyTo(to, { storageIds }, true);
  expect(one).toBe(again);
  expect(fake.objects.get((await storeDoc(one)).key)?.body.toString()).toBe('first');
  expect(fake.objects.get((await storeDoc(two)).key)?.body.toString()).toBe('second');
  expect(fake.requests.PUT).toBe(writes + 2);
});

test('a rolled back copy releases the ceiling and removes its R2 object before a retry', async () => {
  useBlobs(1000, true, { ceilingBytes: 10 });
  const file = await attach(Buffer.from('image'));
  const to = await destination();
  const writes = fake.requests.PUT;
  const { copyStoredFile } = await import('./engine/runtime');
  await expect(edit(async () => {
    await copyStoredFile(file.storageId, { workspaceId: ws, owner: ownerId });
    throw new Error('abort after copying');
  })).rejects.toThrow('abort after copying');
  expect(fake.requests.PUT).toBe(writes + 1);
  expect(fake.objects.size).toBe(1);
  await expect(copyTo(to, { storageId: file.storageId })).resolves.not.toBe(file.storageId);
  expect(fake.objects.size).toBe(2);
});

test('chunked uploads go to R2 under the workspace key, and downloads stream back with Range', async () => {
  const bytes = Buffer.from('abcdefghijklmnopqrstuvwxyz');
  const file = await attach(bytes);
  const doc = await storeDoc(file.storageId);
  expect(doc).toMatchObject({ store: 'r2', key: `${ws}/${doc.path}`, workspaceId: ws, size: 26 });
  expect(fake.objects.get(`${ws}/${doc.path}`)?.body.equals(bytes)).toBe(true);
  expect(await count(`select count(*)::int as count from ${schema}.files`)).toBe(0);

  const whole = await download(file.url);
  expect(whole.status).toBe(200);
  expect(whole.headers.get('accept-ranges')).toBe('bytes');
  expect(whole.headers.get('content-length')).toBe('26');
  expect(Buffer.from(await whole.arrayBuffer()).toString()).toBe('abcdefghijklmnopqrstuvwxyz');

  const middle = await download(file.url, 'bytes=2-4');
  expect(middle.status).toBe(206);
  expect(middle.headers.get('content-range')).toBe('bytes 2-4/26');
  expect(Buffer.from(await middle.arrayBuffer()).toString()).toBe('cde');
  expect(Buffer.from(await (await download(file.url, 'bytes=-3')).arrayBuffer()).toString()).toBe('xyz');
  expect(Buffer.from(await (await download(file.url, 'bytes=20-')).arrayBuffer()).toString()).toBe('uvwxyz');
  expect((await download(file.url, 'bytes=40-50')).status).toBe(416);

  // A link that was never signed reaches no bytes at all.
  const gets = fake.requests.GET ?? 0;
  expect((await serveFile(sql, schema, doc.path, new Request(`https://atlas.test/api/storage/${doc.path}`), secret, blobs)).status).toBe(403);
  expect(fake.requests.GET ?? 0).toBe(gets);
}, 30_000);

test('a multi-chunk file is written to R2 once, reads back intact, and serves ranges across chunk boundaries', async () => {
  useBlobs(10 * MB);
  const bytes = Buffer.alloc(2 * MB + 4321);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) & 0xff;
  const puts = fake.requests.PUT ?? 0;
  const file = await attach(bytes);
  expect((fake.requests.PUT ?? 0) - puts).toBe(1);
  const got = Buffer.from(await (await download(file.url)).arrayBuffer());
  expect(got.equals(bytes)).toBe(true);
  const across = Buffer.from(await (await download(file.url, `bytes=${MB - 10}-${MB + 9}`)).arrayBuffer());
  expect(across.equals(bytes.subarray(MB - 10, MB + 10))).toBe(true);
  expect(ATTACHMENT_CHUNK_BYTES).toBe(MB);
}, 60_000);

test('upload links are single use, even against R2', async () => {
  const url = await fileStorage(sql, schema, secret, blobs).uploadUrl({ target: 'board-1', owner: String(ownerId), workspace: String(ws) });
  const post = () => handleUpload(sql, schema, secret, new Request(url, { method: 'POST', headers: { 'content-type': 'image/png' }, body: new Uint8Array([1, 2, 3]) }), blobs);
  expect((await post()).status).toBe(200);
  const again = await post();
  expect(again.status).toBe(403);
  expect(await again.json()).toEqual({ error: 'This upload link has already been used' });
  expect(fake.objects.size).toBe(1);
});

test('the workspace quota refuses what would exceed it, before any bytes are sent to R2', async () => {
  useBlobs(1000);
  expect((await legacyUpload('board-q', Buffer.alloc(600, 1))).status).toBe(200);
  const puts = fake.requests.PUT ?? 0;
  const refused = await legacyUpload('board-q', Buffer.alloc(600, 2));
  expect(refused.status).toBe(413);
  expect(((await refused.json()) as { error: string }).error).toMatch(/file storage/);
  expect(fake.requests.PUT ?? 0).toBe(puts);

  // A chunked upload is refused when it starts, so its bytes are never sent.
  const start = await att('/api/attachments/start', { method: 'POST', body: JSON.stringify({ docId, name: 'big.bin', contentType: 'application/octet-stream', size: 600, sha256: hex(Buffer.alloc(600)) }) });
  expect(start.status).toBe(413);
  expect(await count(`select count(*)::int as count from ${schema}.file_uploads`)).toBe(0);

  // Deleting the first file frees its bytes against the quota.
  const first = await sql.unsafe(`select id from ${schema}.documents where tbl = '_storage' order by creation_time limit 1`);
  await edit(async (ctx) => { await ctx.storage.delete(first[0].id as Id<'_storage'>); return null; });
  expect((await legacyUpload('board-q', Buffer.alloc(600, 3))).status).toBe(200);
});

/* KOB-28: open sign-up needs a ceiling over every workspace together, or enough accounts add up to an open-ended bill. */

test('the storage ceiling refuses uploads from every workspace once all of them together would pass it', async () => {
  useBlobs(10 * MB, true, { ceilingBytes: 1000, totalTtlMs: 0 });
  // A second workspace, as another account's.
  const other = await edit(async (ctx) => {
    const user = await ctx.db.insert('users', { tokenIdentifier: 'test|other', name: 'Other' });
    const w = await ctx.db.insert('workspaces', { name: 'Other', color: 'red', createdBy: user });
    await ctx.db.insert('members', { workspaceId: w, userId: user, kind: 'human', name: 'Other', role: 'owner' });
    return w;
  });
  const upload = async (workspace: Id<'workspaces'>, bytes: Buffer) => {
    const url = await fileStorage(sql, schema, secret, blobs).uploadUrl({ target: 'board-c', owner: String(ownerId), workspace: String(workspace) });
    return handleUpload(sql, schema, secret, new Request(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(bytes) }), blobs);
  };
  const first = await upload(ws, Buffer.alloc(600, 1));
  expect(first.status).toBe(200);
  const firstId = ((await first.json()) as { storageId: string }).storageId;
  const puts = fake.requests.PUT ?? 0;

  // Well inside the other workspace's own 10 MB quota, but the server is full: refused before any bytes go to R2.
  const refused = await upload(other, Buffer.alloc(500, 2));
  expect(refused.status).toBe(507);
  expect(await refused.json()).toEqual({ error: STORAGE_FULL, code: 'storage_full' });
  expect(STORAGE_FULL).toMatch(/storage is full.*team@krnl\.studio/);
  expect(fake.requests.PUT ?? 0).toBe(puts);

  // A chunked upload is refused when it starts, so no session is left behind and no bytes are sent.
  const start = await att('/api/attachments/start', { method: 'POST', body: JSON.stringify({ docId, name: 'big.bin', contentType: 'application/octet-stream', size: 500, sha256: hex(Buffer.alloc(500)) }) });
  expect(start.status).toBe(507);
  expect(await count(`select count(*)::int as count from ${schema}.file_uploads`)).toBe(0);

  // Reaching the ceiling exactly is allowed; one byte more is not.
  expect((await upload(other, Buffer.alloc(400, 3))).status).toBe(200);
  expect((await upload(other, Buffer.alloc(1, 4))).status).toBe(507);
  const stored = await storeDoc(firstId);

  // A copy is an upload too.
  await expect(fileStorage(sql, schema, secret, blobs).copy(sql, [storedFileOf(stored)], String(other))).rejects.toMatchObject({ data: { code: 'storage_full' } });

  // Deleting a file frees its bytes for everyone.
  await edit(async (ctx) => { await ctx.storage.delete(firstId); return null; });
  expect((await upload(other, Buffer.alloc(500, 5))).status).toBe(200);
});

test('a chunked upload that fitted when it started is not refused when it finishes', async () => {
  useBlobs(10 * MB, true, { ceilingBytes: 600, totalTtlMs: 0 });
  const file = await attach(Buffer.alloc(600, 7));
  expect(file.size).toBe(600);
  expect((await legacyUpload('board-f', Buffer.alloc(1))).status).toBe(507);
});

test('the total of stored bytes is read once and not for every upload', async () => {
  const reads: string[] = [];
  const db = { unsafe: async (query: string) => (reads.push(query), [{ stored: '900' }]) } as unknown as Db;
  const small = createBlobs(sql, schema, null, { ceilingBytes: 1000, totalTtlMs: 60_000 });
  await small.reserveCeiling(db, schema, 50);
  await small.reserveCeiling(db, schema, 40);
  // What this process has accepted counts at once, without another read.
  await expect(small.reserveCeiling(db, schema, 20)).rejects.toMatchObject({ data: { code: 'storage_full' } });
  expect(reads).toHaveLength(1);
  expect(reads[0]).toMatch(/sum\(/);
  // A read per `totalTtlMs`, so deletions elsewhere show up.
  const fresh = createBlobs(sql, schema, null, { ceilingBytes: 1000, totalTtlMs: 0 });
  await fresh.reserveCeiling(db, schema, 1);
  await fresh.reserveCeiling(db, schema, 1);
  expect(reads).toHaveLength(3);
});

test('ATLAS_STORAGE_CEILING_BYTES sets the ceiling, 50 GiB without it or with something unreadable', () => {
  expect(STORAGE_CEILING_BYTES).toBe(50 * 1024 ** 3);
  expect(ceilingFromEnv(undefined)).toBe(STORAGE_CEILING_BYTES);
  expect(ceilingFromEnv('1073741824')).toBe(1024 ** 3);
  expect(ceilingFromEnv(' 2048 ')).toBe(2048);
  for (const bad of ['', ' ', '50GB', '1e3x', '-5', '1.5', 'NaN', '99999999999999999999']) expect(ceilingFromEnv(bad), bad).toBe(STORAGE_CEILING_BYTES);
  vi.stubEnv('ATLAS_STORAGE_CEILING_BYTES', '4096');
  expect(createBlobs(sql, schema, null).ceilingBytes).toBe(4096);
  vi.unstubAllEnvs();
  expect(createBlobs(sql, schema, null).ceilingBytes).toBe(STORAGE_CEILING_BYTES);
});

test('a failed R2 write leaves no metadata, and the sweep clears its note once it is old', async () => {
  fake.failNext('PUT');
  const failed = await legacyUpload('board-f', Buffer.from('lost'));
  expect(failed.status).toBe(503);
  expect(await count(`select count(*)::int as count from ${schema}.documents where tbl = '_storage'`)).toBe(0);
  expect(await count(`select count(*)::int as count from ${schema}.file_blobs where action = 'upload'`)).toBe(1);
  await sql.unsafe(`update ${schema}.file_blobs set created_at = now() - interval '25 hours' where action = 'upload'`);
  await sweep();
  expect(await count(`select count(*)::int as count from ${schema}.file_blobs`)).toBe(0);
});

test('bytes stored by a transaction that then rolled back are removed by the sweep', async () => {
  const fileId = randomUUID(); const key = blobs.driver('r2').key(fileId, String(ws));
  await noteBlob(sql, schema, 'upload', key, fileId, String(ws));
  await blobs.driver('r2').put(sql, key, Buffer.from('stranded'), { size: 8, sha256: hex('stranded'), contentType: 'text/plain' });
  expect(fake.objects.has(key)).toBe(true);
  await sql.unsafe(`update ${schema}.file_blobs set created_at = now() - interval '25 hours' where object_key = $1`, [key]);
  const result = await sweep();
  expect(result.objectsRemoved).toBe(1);
  expect(fake.objects.has(key)).toBe(false);
});

test('unclaimed uploads older than a day are swept from metadata and R2; claimed files are kept', async () => {
  const stray = await legacyUpload('board-s', Buffer.from('stray'));
  const { storageId: strayId } = (await stray.json()) as { storageId: string };
  const kept = await attach(Buffer.from('kept'));
  await age(strayId); await age(kept.storageId);
  const result = await sweep();
  expect(result.released).toBe(1);
  expect(await count(`select count(*)::int as count from ${schema}.documents where id = '${strayId}'`)).toBe(0);
  expect(fake.objects.size).toBe(1);
  expect((await download(kept.url)).status).toBe(200);
});

test('an issue keeps its screenshots through the sweep', async () => {
  const stored = await legacyUpload('site-1', Buffer.from('screenshot'));
  const { storageId } = (await stored.json()) as { storageId: string };
  await edit(async (ctx) => {
    const projectId = await ctx.db.insert('projects', { workspaceId: ws, name: 'App', key: 'APP', color: 'blue', status: 'active', nextIssueNumber: 2, order: 0 });
    const issueId = await ctx.db.insert('issues', { workspaceId: ws, projectId, number: 1, title: 'Pinned', status: 'todo', priority: 0, creatorId: ownerId, labels: ['pin'], rank: 0 });
    await ctx.db.insert('issueMedia', { workspaceId: ws, issueId, storageId: storageId as Id<'_storage'>, createdBy: ownerId, name: 'app-1-page.png', contentType: 'image/png', size: 10, role: 'page' });
    return null;
  });
  await age(storageId);
  expect((await sweep()).released).toBe(0);
  expect(await count(`select count(*)::int as count from ${schema}.documents where id = '${storageId}'`)).toBe(1);
});

test('removing an attachment, or deleting a stored file, removes its bytes through the sweep', async () => {
  const attached = await attach(Buffer.from('attached then removed'));
  const claim = await sql.unsafe(`select id from ${schema}.documents where tbl = 'docMedia' and doc->'storageId' = to_jsonb($1::text)`, [attached.storageId]);
  await edit(async (ctx) => { await ctx.db.delete('docMedia', claim[0].id as Id<'docMedia'>); return null; });
  await age(attached.storageId);
  await sweep();
  expect(fake.objects.size).toBe(0);

  const deleted = await legacyUpload('board-d', Buffer.from('deleted outright'));
  const { storageId } = (await deleted.json()) as { storageId: string };
  await edit(async (ctx) => { await ctx.storage.delete(storageId); return null; });
  // The metadata is gone at once, and the bytes follow on the next sweep.
  expect(await count(`select count(*)::int as count from ${schema}.documents where id = '${storageId}'`)).toBe(0);
  expect(fake.objects.size).toBe(1);
  await sweep();
  expect(fake.objects.size).toBe(0);
});

test('a storage delete inside a transaction that rolls back removes nothing', async () => {
  const stored = await legacyUpload('board-r', Buffer.from('still here'));
  const { storageId } = (await stored.json()) as { storageId: string };
  await expect(edit(async (ctx) => { await ctx.storage.delete(storageId); throw new Error('abandon'); })).rejects.toThrow('abandon');
  expect(await count(`select count(*)::int as count from ${schema}.documents where id = '${storageId}'`)).toBe(1);
  expect(await count(`select count(*)::int as count from ${schema}.file_blobs where action = 'delete'`)).toBe(0);
  expect(fake.objects.size).toBe(1);
});

test('Postgres-era files migrate to R2 with a dry run, idempotently, and purge only after verification', async () => {
  // Legacy files: bytes in Postgres, as before this change. The unclaimed one predates the workspace field.
  useBlobs(10 * MB, false);
  const claimed = await attach(Buffer.from('claimed legacy file'));
  const unclaimed = await legacyUpload('board-m', Buffer.from('unclaimed legacy file'));
  const { storageId: unclaimedId } = (await unclaimed.json()) as { storageId: string };
  await sql.unsafe(`update ${schema}.documents set doc = doc - 'workspaceId' where id = $1`, [unclaimedId]);
  const claimedDoc = await storeDoc(claimed.storageId);
  expect(claimedDoc.store).toBe('postgres');
  expect(await count(`select count(*)::int as count from ${schema}.files`)).toBe(2);

  const r2 = useBlobs(10 * MB);
  const options = { sql, schema, blobs: r2 };
  expect(await migrateFilesToR2({ ...options, dryRun: true })).toMatchObject({ wouldCopy: 2, copied: 0, problems: 0 });
  expect(fake.objects.size).toBe(0);
  expect((await storeDoc(claimed.storageId)).store).toBe('postgres');

  expect(await migrateFilesToR2(options)).toMatchObject({ copied: 2, alreadyInR2: 0, problems: 0 });
  expect(fake.objects.get(`${ws}/${claimedDoc.path}`)?.body.toString()).toBe('claimed legacy file');
  expect(await storeDoc(unclaimedId)).toMatchObject({ store: 'r2', key: `unattached/${(await storeDoc(unclaimedId)).path}` });
  expect(await count(`select count(*)::int as count from ${schema}.files`)).toBe(2); // bytes kept until purged

  // Reads now come from R2, and the file still answers only to its owner's link.
  expect(Buffer.from(await (await download(claimed.url)).arrayBuffer()).toString()).toBe('claimed legacy file');

  // Idempotent: nothing left to copy, and a second pass changes nothing.
  expect(await migrateFilesToR2(options)).toMatchObject({ copied: 0, problems: 0 });
  // Resumable: a file marked back to Postgres whose object already exists is marked again without a new write.
  const puts = fake.requests.PUT ?? 0;
  await sql.unsafe(`update ${schema}.documents set doc = doc - 'store' - 'key' where id = $1`, [claimed.storageId]);
  expect(await migrateFilesToR2(options)).toMatchObject({ copied: 0, alreadyInR2: 1, problems: 0 });
  expect(fake.requests.PUT ?? 0).toBe(puts);
  expect((await storeDoc(claimed.storageId)).store).toBe('r2');

  // Purge: a dry run changes nothing; a copy that differs from Postgres is kept.
  expect(await purgePostgres({ ...options, dryRun: true })).toMatchObject({ wouldPurge: 2, purged: 0 });
  fake.objects.get(`unattached/${(await storeDoc(unclaimedId)).path}`)!.body = Buffer.from('corrupted');
  const purged = await purgePostgres(options);
  expect(purged).toMatchObject({ purged: 1, problems: 1 });
  expect(await count(`select count(*)::int as count from ${schema}.files`)).toBe(1);
  // The surviving row is the one whose R2 copy failed verification.
  expect(await count(`select count(*)::int as count from ${schema}.files where id = '${(await storeDoc(unclaimedId)).path}'`)).toBe(1);
});

test('a Postgres copy whose metadata digest does not match is not migrated', async () => {
  useBlobs(10 * MB, false);
  const file = await attach(Buffer.from('original bytes'));
  // Same length, one byte changed: only the digest check can catch it.
  await sql.unsafe(`update ${schema}.files set content = $2 where id = $1`, [(await storeDoc(file.storageId)).path, Buffer.from('Original bytes')]);
  const logs: string[] = [];
  const result = await migrateFilesToR2({ sql, schema, blobs: useBlobs(10 * MB), log: (l) => logs.push(l) });
  expect(result).toMatchObject({ copied: 0, problems: 1 });
  expect(logs[0]).toMatch(/digest/);
  expect((await storeDoc(file.storageId)).store).toBe('postgres');
  expect(fake.objects.size).toBe(0);
});

test('R2 is chosen only when all of its variables are set, and a partial setup fails closed', () => {
  expect(r2ConfigFromEnv({})).toBeNull();
  expect(() => r2ConfigFromEnv({ R2_BUCKET: 'atlas-files', R2_ACCESS_KEY_ID: 'k' })).toThrow(/partly configured.*R2_SECRET_ACCESS_KEY/);
  expect(r2ConfigFromEnv({ R2_BUCKET: 'atlas-files', R2_ACCOUNT_ID: 'abc123', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's' })).toEqual({
    endpoint: 'https://abc123.r2.cloudflarestorage.com', bucket: 'atlas-files', accessKeyId: 'k', secretAccessKey: 's',
  });
  expect(r2ConfigFromEnv({ R2_BUCKET: 'atlas-files', R2_ENDPOINT: 'http://127.0.0.1:9000/', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's' })?.endpoint).toBe('http://127.0.0.1:9000');
  expect(blobsFromEnv({}, sql, schema).write).toBe('postgres');
  expect(blobsFromEnv({ R2_BUCKET: 'atlas-files', R2_ENDPOINT: fake.endpoint, R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's' }, sql, schema).write).toBe('r2');
});

test('byte ranges: single ranges are served, anything else is served whole or refused', () => {
  expect(byteRange(null, 10)).toBeNull();
  expect(byteRange('bytes=0-3', 10)).toEqual({ start: 0, end: 3 });
  expect(byteRange('bytes=4-', 10)).toEqual({ start: 4, end: 9 });
  expect(byteRange('bytes=-4', 10)).toEqual({ start: 6, end: 9 });
  expect(byteRange('bytes=-40', 10)).toEqual({ start: 0, end: 9 });
  expect(byteRange('bytes=5-100', 10)).toEqual({ start: 5, end: 9 });
  expect(byteRange('bytes=10-', 10)).toBe('unsatisfiable');
  expect(byteRange('bytes=6-2', 10)).toBe('unsatisfiable');
  expect(byteRange('bytes=-0', 10)).toBe('unsatisfiable');
  expect(byteRange('bytes=0-1,4-5', 10)).toBeNull();
  expect(byteRange('items=0-1', 10)).toBeNull();
  expect(byteRange('bytes=0-0', 0)).toBe('unsatisfiable');
});

test('a copy (template attachments) lands in the target workspace, across stores or within R2', async () => {
  useBlobs(10 * MB, false);
  const legacy = await attach(Buffer.from('template picture'));
  const legacyDoc = await storeDoc(legacy.storageId);
  const storage = fileStorage(sql, schema, secret, useBlobs(10 * MB));
  // Postgres bytes into R2: read from the files table, written to a new R2 object.
  const source = { path: legacyDoc.path, store: 'postgres' as const, key: legacyDoc.path, workspaceId: String(ws), size: legacyDoc.size, sha256: legacyDoc.sha256, contentType: legacyDoc.contentType };
  const [crossed] = await sql.begin((tx) => storage.copy(tx, [source], String(ws)));
  expect(crossed.store).toBe('r2');
  expect(fake.objects.get(crossed.key)?.body.toString()).toBe('template picture');
  // R2 into R2: a server-side copy, with no bytes through this process.
  const [again] = await sql.begin((tx) => storage.copy(tx, [{ ...source, path: crossed.path, store: 'r2', key: crossed.key }], String(ws)));
  expect(fake.objects.get(again.key)?.body.toString()).toBe('template picture');
  expect(again.key).not.toBe(crossed.key);
});
