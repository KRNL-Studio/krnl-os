// Adversarial storage checks against disposable, local Postgres only.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type { Id } from '../convex/_generated/dataModel';
import type { MutationCtx } from '../convex/_generated/server';
import { ALL_EDIT } from '../convex/lib/access';
import { attachFile } from '../convex/filesAccess';
import { deleteForeverFor } from '../convex/deleteForever';
import { removeFolder } from '../convex/folders';
import { blocksNode } from '../convex/lib/document';
import { purge } from '../convex/lib/purge';
import { commitPreparedDocument, initializeDocument, liveDocument } from '../convex/prosemirror';
import { configure, newRoot, recordUpload, runAction, runMutation, runQuery, runStorageMutation, type Identity, type StorageContext } from './engine/runtime';
import { ddl } from './engine/sql';
import { createBlobs, reserveStorage } from './blobs';
import { moduleLoaders } from './modules';
import { dropSchema } from './testing';
import { ATTACHMENT_CHUNK_BYTES, ATTACHMENT_MAX_BYTES, DOWNLOAD_TTL_MS, STORED_FILE_CSP, cleanupExpiredUploads, fileStorage, handleAttachment, handleUpload, servedAs, serveFile } from './files';

const DB = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const secret = 'private-files-test-secret';
const identity = (subject: string): Identity => ({ issuer: 'test', subject, tokenIdentifier: `test|${subject}` });
const owner = identity('owner'); const viewer = identity('viewer'); const outsider = identity('outsider');
const hex = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
let sql: postgres.Sql<Record<string, never>>; let schema: string;
let ws: Id<'workspaces'>; let docId: Id<'docs'>; let otherDocId: Id<'docs'>; let foreignDocId: Id<'docs'>; let viewerId: Id<'members'>; let outsiderId: Id<'members'>; let foreignWs: Id<'workspaces'>; let ownerId: Id<'members'>; let projectId: Id<'projects'>; let folderId: Id<'folders'>;
const pathOf = (url: string) => decodeURIComponent(new URL(url).pathname.split('/').at(-1)!);
const query = (as: Identity | null, path: string, args: Record<string, unknown>) => runQuery(newRoot(as), { component: '', udfPath: path }, args);
const edit = (as: Identity, fn: Parameters<typeof runStorageMutation>[1]) => runStorageMutation(newRoot(as), fn);

beforeAll(() => {
  if (!/127\.0\.0\.1|localhost/.test(DB)) throw new Error('File tests require isolated local Postgres');
  sql = postgres(DB, { max: 6, onnotice: () => {}, prepare: false });
  process.env.ATLAS_PUBLIC_URL = 'https://atlas.test';
});
beforeEach(async () => {
  schema = `files_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  await sql.unsafe(ddl(schema));
  const modules = moduleLoaders(); const base = modules[''];
  modules[''] = path => path === 'filesAccess' ? import('../convex/filesAccess') : base(path);
  configure({ sql, schema, modules, topicSecret: secret, storage: fileStorage(sql, schema, secret), notify: async () => {} });
  await edit(owner, async ctx => {
    const user = await ctx.db.insert('users', { tokenIdentifier: owner.tokenIdentifier, name: 'Owner' });
    const viewUser = await ctx.db.insert('users', { tokenIdentifier: viewer.tokenIdentifier, name: 'Viewer' });
    const foreignUser = await ctx.db.insert('users', { tokenIdentifier: outsider.tokenIdentifier, name: 'Outsider' });
    ws = await ctx.db.insert('workspaces', { name: 'Private', color: 'blue', createdBy: user });
    foreignWs = await ctx.db.insert('workspaces', { name: 'Foreign', color: 'red', createdBy: foreignUser });
    ownerId = await ctx.db.insert('members', { workspaceId: ws, userId: user, kind: 'human', name: 'Owner', role: 'owner' });
    viewerId = await ctx.db.insert('members', { workspaceId: ws, userId: viewUser, kind: 'human', name: 'Viewer', role: 'member' });
    outsiderId = await ctx.db.insert('members', { workspaceId: foreignWs, userId: foreignUser, kind: 'human', name: 'Outsider', role: 'owner' });
    await ctx.db.insert('grants', { workspaceId: ws, memberId: viewerId, perms: ALL_EDIT });
    projectId = await ctx.db.insert('projects', { workspaceId: ws, name: 'Project', key: 'P', color: 'blue', status: 'active', nextIssueNumber: 1, order: 0 });
    folderId = await ctx.db.insert('folders', { workspaceId: ws, projectId, name: 'Private folder', order: 0 });
    docId = await ctx.db.insert('docs', { workspaceId: ws, projectId, folderId, title: 'Source PDF', markdown: '', createdBy: ownerId, updatedBy: ownerId, updatedAt: Date.now(), archived: false });
    otherDocId = await ctx.db.insert('docs', { workspaceId: ws, title: 'Other doc', markdown: '', createdBy: ownerId, updatedBy: ownerId, updatedAt: Date.now(), archived: false });
    foreignDocId = await ctx.db.insert('docs', { workspaceId: foreignWs, title: 'Foreign doc', markdown: '', createdBy: outsiderId, updatedBy: outsiderId, updatedAt: Date.now(), archived: false });
    return null;
  });
});
afterEach(async () => { await dropSchema(sql, schema); });
afterAll(async () => { await sql.end(); });

function deps() {
  return {
    sql, schema, secret,
    authenticate: async (req: Request): Promise<StorageContext | null> => {
      const who = req.headers.get('authorization');
      return who === 'Bearer owner' ? { identity: owner } : who === 'Bearer viewer' ? { identity: viewer } : who === 'Bearer outsider' ? { identity: outsider } : null;
    },
  };
}
async function request(path: string, as = 'owner', init: RequestInit = {}) {
  const response = await handleAttachment(new Request(`https://atlas.test${path}`, { ...init, headers: { authorization: `Bearer ${as}`, ...Object.fromEntries(new Headers(init.headers)) } }), deps());
  if (!response) throw new Error('No matching attachment route');
  return response;
}
async function start(bytes: Uint8Array, a: { docId?: string; sha256?: string; as?: string; name?: string; contentType?: string } = {}) {
  const res = await request('/api/attachments/start', a.as ?? 'owner', { method: 'POST', body: JSON.stringify({ docId: a.docId ?? docId, name: a.name ?? 'private.pdf', contentType: a.contentType ?? 'application/pdf', size: bytes.length, sha256: a.sha256 ?? hex(bytes) }) });
  expect(res.status).toBe(200);
  return await res.json() as { uploadId: string; uploadKey: string; chunkBytes: number };
}
type Session = Awaited<ReturnType<typeof start>>;
const chunk = (session: Session, index: number, bytes: Uint8Array, as = 'owner', key = session.uploadKey) => request(`/api/attachments/${session.uploadId}/chunk/${index}`, as, { method: 'PUT', headers: { 'x-atlas-upload-key': key }, body: bytes as BodyInit });
const finish = (session: Session, as = 'owner', key = session.uploadKey) => request(`/api/attachments/${session.uploadId}/finish`, as, { method: 'POST', headers: { 'x-atlas-upload-key': key } });
async function uploaded(bytes = Buffer.from('private binary attachment'), as = 'owner', target = docId, contentType?: string) {
  const session = await start(bytes, { as, docId: target, contentType });
  for (let offset = 0, index = 0; offset < bytes.length; offset += session.chunkBytes, index++) expect((await chunk(session, index, bytes.subarray(offset, offset + session.chunkBytes), as)).status).toBe(200);
  const done = await finish(session, as); expect(done.status).toBe(200);
  return { session, file: await done.json() as { storageId: Id<'_storage'>; url: string; size: number; name: string; contentType: string } };
}
async function download(url: string) { return serveFile(sql, schema, pathOf(url), new Request(url), secret); }

test('private binary round-trip works across small chunks and finalization is idempotent', async () => {
  const bytes = Buffer.alloc(5 * 1024 * 1024 + 71, 0x3a); bytes[42] = 0xff;
  const { session, file } = await uploaded(bytes);
  expect(file).toMatchObject({ name: 'private.pdf', size: bytes.length, contentType: 'application/pdf' });
  const same = await finish(session); expect(same.status).toBe(200); expect(await same.json()).toMatchObject({ storageId: file.storageId });
  const response = await download(file.url); expect(response.status).toBe(200);
  // Cacheable by this browser only, and never past the link's own expiry.
  const maxAge = Number(/^private, max-age=(\d+)$/.exec(response.headers.get('cache-control') ?? '')?.[1]);
  expect(maxAge).toBeGreaterThan(0);
  expect(maxAge).toBeLessThanOrEqual(600);
  expect(response.headers.get('content-disposition')).toContain('attachment');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  // Buffer.equals: vitest's deep equality walks each byte of a 5 MB buffer and takes tens of seconds.
  expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
  const rows = await sql.unsafe(`select count(*)::int as count from ${schema}.file_upload_chunks`);
  expect(rows[0].count).toBe(0);
}, 60_000);

test('one reader gets the same file link within a window, so the browser can reuse it', async () => {
  const { file } = await uploaded();
  const again = await download(file.url);
  expect(again.status).toBe(200);
  const storage = fileStorage(sql, schema, secret);
  const path = pathOf(file.url);
  const context = { identity: null, credential: { tokenHash: 'h', agent: 'a' } };
  const first = storage.publicUrl(path, file.storageId, context);
  expect(storage.publicUrl(path, file.storageId, context)).toBe(first);
  const exp = JSON.parse(Buffer.from(new URL(first).searchParams.get('token')!.split('.')[0], 'base64url').toString()).exp;
  expect(exp % (5 * 60_000)).toBe(0);
  expect(exp - Date.now()).toBeGreaterThan(DOWNLOAD_TTL_MS - 1000);
});

test('unsigned URLs, token alteration, expired links and links for another path fail closed', async () => {
  const { file } = await uploaded(); const url = new URL(file.url);
  expect((await serveFile(sql, schema, pathOf(file.url))).status).toBe(403);
  const old = new URL(file.url); old.search = ''; expect((await download(old.toString())).status).toBe(403);
  url.searchParams.set('storageId', 'some-other-id'); expect((await download(url.toString())).status).toBe(403);
  url.href = file.url; const [payload] = url.searchParams.get('token')!.split('.');
  const signed = JSON.parse(Buffer.from(payload, 'base64url').toString()); signed.exp = Date.now() - 1;
  const expired = Buffer.from(JSON.stringify(signed)).toString('base64url');
  url.searchParams.set('token', `${expired}.${createHmac('sha256', secret).update(`download:${expired}`).digest('base64url')}`);
  expect((await download(url.toString())).status).toBe(403);
  signed.exp = Date.now() + DOWNLOAD_TTL_MS * 3;
  const future = Buffer.from(JSON.stringify(signed)).toString('base64url');
  url.searchParams.set('token', `${future}.${createHmac('sha256', secret).update(`download:${future}`).digest('base64url')}`);
  expect((await download(url.toString())).status).toBe(403);
  expect((await serveFile(sql, schema, randomUUID(), new Request(file.url), secret)).status).toBe(403);
});

test('a previously minted URL stops working after folder or workspace access is revoked', async () => {
  const { file } = await uploaded(undefined, 'viewer');
  expect((await download(file.url)).status).toBe(200);
  await edit(owner, async ctx => { await ctx.db.patch('folders', folderId, { restrictedTo: [] }); return null; });
  expect((await download(file.url)).status).toBe(403);
  expect(await query(viewer, 'filesAccess:read', { storageId: file.storageId })).toBeNull();
  await edit(owner, async ctx => { await ctx.db.patch('folders', folderId, { restrictedTo: undefined }); await ctx.db.patch('members', viewerId, { removed: true }); return null; });
  expect((await download(file.url)).status).toBe(403);
});

test('attachment bytes cannot cross workspaces or be rebound to another document or board', async () => {
  const { file } = await uploaded();
  expect(await query(outsider, 'filesAccess:read', { storageId: file.storageId })).toBeNull();
  // Someone else's upload is answered as one that is not there, attached or not (KOB-440).
  await expect(runMutation(newRoot(outsider), { component: '', udfPath: 'filesAccess:attach' }, { docId: foreignDocId, storageId: file.storageId, name: 'steal.pdf' })).rejects.toThrow('No valid recent upload');
  await expect(runMutation(newRoot(owner), { component: '', udfPath: 'filesAccess:attach' }, { docId: otherDocId, storageId: file.storageId, name: 'steal.pdf' })).rejects.toThrow(/another attachment/);
  const boardId = await edit(owner, ctx => ctx.db.insert('boards', { workspaceId: ws, name: 'Board', theme: 'paper', board: '{}', snapshotAt: 0, createdBy: ownerId, updatedBy: ownerId, updatedAt: Date.now(), archived: false }));
  await expect(runMutation(newRoot(owner), { component: '', udfPath: 'boards:addMedia' }, { boardId, storageId: file.storageId, name: 'a'.repeat(40) + '.png' })).rejects.toThrow(/another attachment/);
  expect((await download(file.url)).status).toBe(200);
});

test('an editor can remove an attachment the page no longer shows, and its bytes go with it', async () => {
  const { file } = await uploaded();
  const detach = (as: Identity) => runMutation(newRoot(as), { component: '', udfPath: 'filesAccess:detach' }, { docId, storageId: file.storageId });
  // The page still shows the file: removing it would break the page.
  await edit(owner, ctx => ctx.db.patch('docs', docId, { markdown: `![](atlas://file/${file.storageId})` }));
  await expect(detach(owner)).rejects.toThrow(/still shows this file/);
  await edit(owner, ctx => ctx.db.patch('docs', docId, { markdown: 'No file here now' }));
  await expect(detach(outsider)).rejects.toThrow();
  await expect(runMutation(newRoot(owner), { component: '', udfPath: 'filesAccess:detach' }, { docId: otherDocId, storageId: file.storageId })).rejects.toThrow(/not attached/);
  expect(await detach(owner)).toBeNull();
  expect(await query(owner, 'filesAccess:list', { docId })).toEqual([]);
  expect(await query(owner, 'filesAccess:read', { storageId: file.storageId })).toBeNull();
  expect((await download(file.url)).status).not.toBe(200);
  const stored = await sql.unsafe(`select count(*)::int as count from ${schema}.files`); expect(stored[0].count).toBe(0);
});

test('a file an older revision shows leaves the page but stays readable, so the revision still opens', async () => {
  const { file } = await uploaded();
  const detach = () => runMutation(newRoot(owner), { component: '', udfPath: 'filesAccess:detach' }, { docId, storageId: file.storageId });
  await edit(owner, async ctx => {
    await ctx.db.insert('docRevisions', { docId, workspaceId: ws, revision: 1, markdown: `See ![](atlas://file/${file.storageId})`, createdBy: ownerId, createdAt: Date.now(), kind: 'edit' });
    await ctx.db.patch('docs', docId, { markdown: 'The image is gone from the page now' });
    return null;
  });
  expect(await detach()).toBeNull();
  // Off the page's attachment list, but the revision's image still loads.
  expect(await query(owner, 'filesAccess:list', { docId })).toEqual([]);
  expect(await query(owner, 'filesAccess:read', { storageId: file.storageId })).not.toBeNull();
  expect((await download(file.url)).status).toBe(200);
  // Removing it again says it is not attached.
  await expect(detach()).rejects.toThrow(/not attached/);
});

async function legacyUpload(owner: Id<'members'>, workspace: Id<'workspaces'>) {
  const url = await fileStorage(sql, schema, secret).uploadUrl({ target: 'legacy', owner: String(owner), workspace: String(workspace) });
  const result = await handleUpload(sql, schema, secret, new Request(url, { method: 'POST', body: 'small' })); expect(result.status).toBe(200);
  return (await result.json() as { storageId: Id<'_storage'> }).storageId;
}
const showing = (storageId: string, text = 'See the file') => JSON.stringify(blocksNode([
  { type: 'paragraph', content: [{ type: 'text', text, styles: {} }] },
  { type: 'image', props: { url: `atlas://file/${storageId}` } },
]).toJSON());

test('a file another page or its revision shows stays when it is taken off its own page (KOB-406)', async () => {
  const { file } = await uploaded();
  const detach = () => runMutation(newRoot(owner), { component: '', udfPath: 'filesAccess:detach' }, { docId, storageId: file.storageId });
  // The other page came to show the file before pages were held to their own files.
  await edit(owner, ctx => ctx.db.patch('docs', otherDocId, { markdown: `![](atlas://file/${file.storageId})` }));
  expect(await detach()).toBeNull();
  // Off its own page's list, but the other page still shows it, through the claim that stays.
  expect(await query(owner, 'filesAccess:list', { docId })).toEqual([]);
  expect(await query(owner, 'filesAccess:read', { storageId: file.storageId })).not.toBeNull();
  expect((await download(file.url)).status).toBe(200);
  await expect(detach()).rejects.toThrow(/not attached/);
  // Only a revision of the other page shows the second file: it stays as well.
  const second = (await uploaded()).file;
  await edit(owner, async ctx => {
    await ctx.db.patch('docs', otherDocId, { markdown: 'Nothing shown now' });
    await ctx.db.insert('docRevisions', { docId: otherDocId, workspaceId: ws, revision: 1, markdown: `![](atlas://file/${second.storageId})`, createdBy: ownerId, createdAt: Date.now(), kind: 'edit' });
    return null;
  });
  expect(await runMutation(newRoot(owner), { component: '', udfPath: 'filesAccess:detach' }, { docId, storageId: second.storageId })).toBeNull();
  expect((await download(second.url)).status).toBe(200);
  // A page in another workspace does not hold it: its reference could never be read.
  const third = (await uploaded()).file;
  await edit(owner, ctx => ctx.db.patch('docs', foreignDocId, { markdown: `![](atlas://file/${third.storageId})` }));
  expect(await runMutation(newRoot(owner), { component: '', udfPath: 'filesAccess:detach' }, { docId, storageId: third.storageId })).toBeNull();
  expect((await download(third.url)).status).not.toBe(200);
});

test('detach skips unrelated revisions and ignores file references in another workspace (KOB-441)', async () => {
  const { file } = await uploaded();
  await sql.unsafe(`insert into ${schema}.documents (id, tbl, creation_time, doc)
    select 'unrelated-' || n, 'docRevisions', n, jsonb_build_object('workspaceId', $1::text, 'docId', $2::text,
      'revision', n, 'markdown', 'Unrelated') from generate_series(1, 2000) n`, [ws, otherDocId]);
  await edit(outsider, async ctx => {
    await ctx.db.insert('docRevisions', { docId: foreignDocId, workspaceId: foreignWs, revision: 1,
      markdown: `![](atlas://file/${file.storageId})`, createdBy: outsiderId, createdAt: Date.now(), kind: 'edit' });
  });
  expect(await runMutation(newRoot(owner), { component: '', udfPath: 'filesAccess:detach' }, { docId, storageId: file.storageId })).toBeNull();
  expect((await download(file.url)).status).not.toBe(200);
});

function uploadLatch<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

test('a deletion cannot release an uncommitted upload reservation in another workspace', async () => {
  const blobs = createBlobs(sql, schema, null, { ceilingBytes: 100 });
  const put = (tx: Parameters<typeof blobs.reserveCeiling>[0], id: string, workspaceId: string, size: number) =>
    tx.unsafe(`insert into ${schema}.documents (id, tbl, creation_time, doc)
      values ($1, '_storage', 1, jsonb_build_object('workspaceId', $2::text, 'size', $3::int))`, [id, workspaceId, size]);
  await put(sql, 'old-ceiling-file', foreignWs, 20);
  const reserved = uploadLatch<void>();
  const resume = uploadLatch<void>();
  const first = sql.begin('read write', async (tx) => {
    await reserveStorage(tx, schema, blobs, ws, 60);
    reserved.resolve();
    await resume.promise;
    await put(tx, 'first-ceiling-file', ws, 60);
  });
  try {
    await Promise.race([reserved.promise, first]);
    await sql.unsafe(`delete from ${schema}.documents where id = 'old-ceiling-file'`);
    const pid = uploadLatch<number>();
    const second = sql.begin('read write', async (tx) => {
      const [row] = await tx.unsafe('select pg_backend_pid() as pid');
      pid.resolve(Number(row.pid));
      await reserveStorage(tx, schema, blobs, foreignWs, 60);
      await put(tx, 'second-ceiling-file', foreignWs, 60);
    }).then(() => null, (error: unknown) => error);
    const backend = await pid.promise;
    await Promise.race([
      second,
      vi.waitFor(async () => {
        const [row] = await sql.unsafe('select cardinality(pg_blocking_pids($1)) as blockers', [backend]);
        expect(Number(row.blockers)).toBeGreaterThan(0);
      }),
    ]);
    resume.resolve();
    await first;
    expect(await second).toMatchObject({ data: { code: 'storage_full' } });
  } finally {
    resume.resolve();
    await first;
  }
});

test('a committed file deletion and upload expiry release the ceiling immediately', async () => {
  const { file } = await uploaded(Buffer.from('abc'));
  const blobs = createBlobs(sql, schema, null, { ceilingBytes: 3 });
  await blobs.reserveCeiling(sql, schema, 0);
  await expect(blobs.reserveCeiling(sql, schema, 1)).rejects.toThrow(/storage is full/);
  await runMutation(newRoot(owner), { component: '', udfPath: 'filesAccess:detach' }, { docId, storageId: file.storageId });
  await expect(blobs.reserveCeiling(sql, schema, 3)).resolves.toBeUndefined();

  const upload = await start(Buffer.from('abc'));
  const pending = createBlobs(sql, schema, null, { ceilingBytes: 3 });
  await expect(pending.reserveCeiling(sql, schema, 1)).rejects.toThrow(/storage is full/);
  await sql.unsafe(`update ${schema}.file_uploads set expires_at = now() - interval '1 second' where id = $1`, [upload.uploadId]);
  await cleanupExpiredUploads(sql, schema);
  await expect(pending.reserveCeiling(sql, schema, 3)).resolves.toBeUndefined();
});

test('a page cannot newly show a file another page holds, and keeps one it already showed (KOB-406)', async () => {
  const { file } = await uploaded();
  const me = async (ctx: Parameters<Parameters<typeof edit>[1]>[0]) => (await ctx.db.get('members', ownerId))!;
  await expect(edit(owner, async ctx => initializeDocument(ctx, otherDocId, ownerId, showing(file.storageId)))).rejects.toThrow('That file is attached to another page. Upload it to this page instead.');
  // Its own page may show it, and a file no page holds is no one else's.
  await edit(owner, async ctx => initializeDocument(ctx, docId, ownerId, showing(file.storageId)));
  await edit(owner, async ctx => initializeDocument(ctx, otherDocId, ownerId, showing(await legacyUpload(ownerId, ws))));
  const write = (page: Id<'docs'>, content: string) => edit(owner, async ctx => {
    const live = await liveDocument(ctx, page);
    return commitPreparedDocument(ctx, await me(ctx), { docId: page, content, baseVersion: live.version });
  });
  await expect(write(otherDocId, showing(file.storageId))).rejects.toThrow(/attached to another page/);
  // A file the page showed before it was claimed elsewhere keeps its place while the page is edited.
  const held = await legacyUpload(ownerId, ws);
  await write(otherDocId, showing(held));
  await edit(owner, async ctx => attachFile(ctx, await me(ctx), { docId, storageId: held, name: 'held.pdf' }));
  expect(await write(otherDocId, showing(held, 'Edited around the file'))).toMatchObject({ markdown: expect.stringContaining('Edited around the file') });
});

test('only an app file URL claims an escaped storage id', async () => {
  const { file } = await uploaded();
  const id = file.storageId;
  // The browser reads `storageId=%6b...` as `storageId=k...`.
  const escaped = `%${id.charCodeAt(0).toString(16)}${id.slice(1)}`;
  const loose = await legacyUpload(ownerId, ws);
  await edit(owner, async ctx => initializeDocument(ctx, otherDocId, ownerId, showing(loose)));
  const write = (url: string) => edit(owner, async ctx => {
    const live = await liveDocument(ctx, otherDocId);
    const content = JSON.stringify(blocksNode([{ type: 'image', props: { url } }]).toJSON());
    return commitPreparedDocument(ctx, await ctx.db.get('members', ownerId), { docId: otherDocId, content, baseVersion: live.version });
  });
  await expect(write(`https://atlas.test/api/storage/x?storageId=${escaped}`)).rejects.toThrow(/attached to another page/);
  for (const url of [`storageId=atlas://file/${id}`, `https://example.com/api/storage/x?storageId=${id}`, `/other?storageId=${id}`])
    await expect(write(url)).resolves.toMatchObject({ markdown: expect.stringContaining(url) });
  // A page that came to show it through an escaped link keeps it when it is taken off its own page.
  await edit(owner, ctx => ctx.db.patch('docs', otherDocId, { markdown: `![](https://atlas.test/api/storage/x?storageId=${escaped})` }));
  expect(await runMutation(newRoot(owner), { component: '', udfPath: 'filesAccess:detach' }, { docId, storageId: id })).toBeNull();
  expect((await download(file.url)).status).toBe(200);
});

test('detach first records typing not yet in the page row (KOB-406)', async () => {
  const { file } = await uploaded();
  await edit(owner, async (ctx: MutationCtx) => {
    await initializeDocument(ctx, docId, ownerId, showing(await legacyUpload(ownerId, ws)));
    const live = await liveDocument(ctx, docId);
    await commitPreparedDocument(ctx, (await ctx.db.get('members', ownerId))!, { docId, content: showing(file.storageId), baseVersion: live.version });
    // As if the image came in by typing whose copy in the page row and history has not settled.
    await ctx.db.patch('docs', docId, { markdown: '', blocks: [] });
    for (const r of await ctx.db.query('docRevisions').withIndex('by_docId_and_revision', q => q.eq('docId', docId)).collect()) await ctx.db.delete('docRevisions', r._id);
    await ctx.db.insert('docEdits', { docId, workspaceId: ws, memberId: ownerId, fromVersion: live.version });
    return null;
  });
  await expect(runMutation(newRoot(owner), { component: '', udfPath: 'filesAccess:detach' }, { docId, storageId: file.storageId }))
    .rejects.toThrow('The page still shows this file. Remove it from the page first.');
  expect((await download(file.url)).status).toBe(200);
});

test('a file stays while typing on another page is not yet recorded (KOB-406)', async () => {
  const { file } = await uploaded();
  // The other page took the file in by typing while no page held it; its row has not settled yet.
  await edit(owner, async (ctx: MutationCtx) => {
    await initializeDocument(ctx, otherDocId, ownerId, showing(file.storageId), 'legacy content', 'restore');
    await ctx.db.patch('docs', otherDocId, { markdown: '', blocks: [] });
    for await (const revision of ctx.db.query('docRevisions').withIndex('by_docId_and_revision', q => q.eq('docId', otherDocId)))
      await ctx.db.delete('docRevisions', revision._id);
    await ctx.db.insert('docEdits', { docId: otherDocId, workspaceId: ws, memberId: ownerId, fromVersion: 0 });
  });
  expect(await runMutation(newRoot(owner), { component: '', udfPath: 'filesAccess:detach' }, { docId, storageId: file.storageId })).toBeNull();
  expect(await query(owner, 'filesAccess:list', { docId })).toEqual([]);
  expect((await download(file.url)).status).toBe(200);
});

test('attach refuses an upload from another workspace or by another member (KOB-407)', async () => {
  const attach = (as: Identity, storageId: Id<'_storage'>) => runMutation(newRoot(as), { component: '', udfPath: 'filesAccess:attach' }, { docId, storageId, name: 'taken.pdf' });
  const foreign = await legacyUpload(outsiderId, foreignWs);
  await expect(attach(owner, foreign)).rejects.toThrow('No valid recent upload');
  const viewers = await legacyUpload(viewerId, ws);
  await expect(attach(owner, viewers)).rejects.toThrow('No valid recent upload');
  expect(await query(owner, 'filesAccess:read', { storageId: foreign })).toBeNull();
  expect(await attach(viewer, viewers)).toMatchObject({ storageId: viewers, name: 'taken.pdf' });
});

test('unfinished upload and expired session have no readable public bytes', async () => {
  const bytes = Buffer.from('unfinished'); const session = await start(bytes);
  expect((await finish(session)).status).toBe(409);
  const files = await sql.unsafe(`select count(*)::int as count from ${schema}.files`); expect(files[0].count).toBe(0);
  await sql.unsafe(`update ${schema}.file_uploads set expires_at=now()-interval '1 second' where id=$1`, [session.uploadId]);
  expect((await chunk(session, 0, bytes)).status).toBe(403);
  // Expired sessions are cleared by the cron and by the next upload start, not by chunk requests.
  await cleanupExpiredUploads(sql, schema);
  const sessions = await sql.unsafe(`select count(*)::int as count from ${schema}.file_uploads`); expect(sessions[0].count).toBe(0);
});

test('chunk requests enforce order, exact size, capability, owner and identical retries', async () => {
  const bytes = Buffer.alloc(ATTACHMENT_CHUNK_BYTES + 2, 7); const session = await start(bytes);
  expect((await chunk(session, 1, bytes.subarray(ATTACHMENT_CHUNK_BYTES))).status).toBe(409);
  expect((await chunk(session, 0, bytes.subarray(0, 8))).status).toBe(400);
  expect((await chunk(session, 0, bytes.subarray(0, ATTACHMENT_CHUNK_BYTES), 'viewer')).status).toBe(403);
  expect((await chunk(session, 0, bytes.subarray(0, ATTACHMENT_CHUNK_BYTES), 'owner', 'A'.repeat(43))).status).toBe(403);
  expect((await chunk(session, 0, bytes.subarray(0, ATTACHMENT_CHUNK_BYTES))).status).toBe(200);
  expect((await chunk(session, 0, bytes.subarray(0, ATTACHMENT_CHUNK_BYTES))).status).toBe(200);
  expect((await chunk(session, 0, Buffer.alloc(ATTACHMENT_CHUNK_BYTES, 8))).status).toBe(409);
  expect((await chunk(session, 1, bytes.subarray(ATTACHMENT_CHUNK_BYTES))).status).toBe(200);
  expect((await finish(session)).status).toBe(200);
});

test('body and whole-file limits, checksum and content-type validation reject unsafe uploads', async () => {
  const session = await start(Buffer.alloc(ATTACHMENT_CHUNK_BYTES + 1));
  expect((await chunk(session, 0, Buffer.alloc(ATTACHMENT_CHUNK_BYTES + 1))).status).toBe(413);
  const wrong = await start(Buffer.from('wrong'), { sha256: '0'.repeat(64) });
  expect((await chunk(wrong, 0, Buffer.from('wrong'))).status).toBe(200);
  expect((await finish(wrong)).status).toBe(422);
  const fileRows = await sql.unsafe(`select count(*)::int as count from ${schema}.files`); expect(fileRows[0].count).toBe(0);
  const huge = await request('/api/attachments/start', 'owner', { method: 'POST', body: JSON.stringify({ docId, name: 'big', contentType: 'application/pdf', size: ATTACHMENT_MAX_BYTES + 1, sha256: '0'.repeat(64) }) }); expect(huge.status).toBe(400);
  const type = await request('/api/attachments/start', 'owner', { method: 'POST', body: JSON.stringify({ docId, name: 'bad', contentType: 'text/html\r\nx-header: bad', size: 0, sha256: hex('') }) }); expect(type.status).toBe(400);
});

test('permissions are checked again at finish and unauthenticated upload start is refused', async () => {
  const bytes = Buffer.from('revoked'); const session = await start(bytes, { as: 'viewer' });
  expect((await chunk(session, 0, bytes, 'viewer')).status).toBe(200);
  await edit(owner, async ctx => { await ctx.db.patch('folders', folderId, { restrictedTo: [] }); return null; });
  expect((await finish(session, 'viewer')).status).toBe(403);
  const fileRows = await sql.unsafe(`select count(*)::int as count from ${schema}.files`); expect(fileRows[0].count).toBe(0);
  const unsigned = await handleAttachment(new Request('https://atlas.test/api/attachments/start', { method: 'POST', body: '{}' }), deps()); expect(unsigned?.status).toBe(401);
  const cross = await request('/api/attachments/start', 'outsider', { method: 'POST', body: JSON.stringify({ docId, name: 'bad', contentType: 'application/pdf', size: 0, sha256: hex('') }) }); expect(cross.status).toBe(403);
});

test('unattached legacy uploads stay private and attachment names cannot inject headers', async () => {
  const uploadUrl = await fileStorage(sql, schema, secret).uploadUrl({ target: 'legacy', owner: String(ownerId), workspace: String(ws) });
  const result = await handleUpload(sql, schema, secret, new Request(uploadUrl, { method: 'POST', body: 'small' })); expect(result.status).toBe(200);
  const { storageId } = await result.json() as { storageId: Id<'_storage'> };
  const raw = await sql.unsafe(`select doc->>'path' as path from ${schema}.documents where id=$1`, [storageId]);
  const url = fileStorage(sql, schema, secret).publicUrl(String(raw[0].path), storageId, { identity: owner });
  expect((await download(url)).status).toBe(403);
  await edit(owner, async ctx => attachFile(ctx, (await ctx.db.get('members', ownerId)), { docId, storageId, name: '../bad\r\n"name.pdf' }));
  const response = await download(url); expect(response.status).toBe(200); expect(response.headers.get('content-disposition')).not.toMatch(/[\r\n]/);
  const expired = new URL(uploadUrl); expired.searchParams.set('exp', 'NaN');
  expect((await handleUpload(sql, schema, secret, new Request(expired, { method: 'POST', body: 'small' }))).status).toBe(403);
});

test('board media URLs follow current board permissions and idempotent reuse retains original bytes', async () => {
  const boardId = await edit(owner, ctx => ctx.db.insert('boards', { workspaceId: ws, projectId, folderId, name: 'Board', theme: 'paper', board: '{}', snapshotAt: 0, createdBy: ownerId, updatedBy: ownerId, updatedAt: Date.now(), archived: false }));
  // The link the board's editor is given: bound to this board and to that editor, for one upload.
  const url = await fileStorage(sql, schema, secret).uploadUrl({ target: boardId, owner: viewerId, workspace: ws });
  const up = await handleUpload(sql, schema, secret, new Request(url, { method: 'POST', headers: { 'content-type': 'image/png' }, body: new Uint8Array([1,2,3]) }));
  const { storageId } = await up.json() as { storageId: Id<'_storage'> };
  const name = 'a'.repeat(40) + '.png';
  const args = { boardId, storageId, name };
  const first = await runMutation(newRoot(viewer), { component: '', udfPath: 'boards:addMedia' }, args);
  await runMutation(newRoot(viewer), { component: '', udfPath: 'boards:addMedia' }, args);
  expect(Buffer.from(await (await download(first)).arrayBuffer())).toEqual(Buffer.from([1,2,3]));
  await edit(owner, async ctx => { await ctx.db.patch('folders', folderId, { restrictedTo: [] }); return null; });
  expect((await download(first)).status).toBe(403);
});

test('a board upload link works once, and only for the board and member it was minted for (SEC-10)', async () => {
  const boardId = await edit(owner, ctx => ctx.db.insert('boards', { workspaceId: ws, projectId, folderId, name: 'Link board', theme: 'paper', board: '{}', snapshotAt: 0, createdBy: ownerId, updatedBy: ownerId, updatedAt: Date.now(), archived: false }));
  const otherId = await edit(owner, ctx => ctx.db.insert('boards', { workspaceId: ws, projectId, folderId, name: 'Other board', theme: 'paper', board: '{}', snapshotAt: 0, createdBy: ownerId, updatedBy: ownerId, updatedAt: Date.now(), archived: false }));
  const post = (u: string) => handleUpload(sql, schema, secret, new Request(u, { method: 'POST', headers: { 'content-type': 'image/png' }, body: new Uint8Array([9]) }));
  const link = await fileStorage(sql, schema, secret).uploadUrl({ target: boardId, owner: viewerId, workspace: ws });

  // Retargeting the link to another board invalidates its signature.
  const retargeted = new URL(link); retargeted.searchParams.set('target', String(otherId));
  expect((await post(retargeted.toString())).status).toBe(403);
  // A link cannot be re-minted by swapping the owner either.
  const reowned = new URL(link); reowned.searchParams.set('owner', String(ownerId));
  expect((await post(reowned.toString())).status).toBe(403);

  expect((await post(link)).status).toBe(200);
  const again = await post(link);
  expect(again.status).toBe(403);
  expect(await again.json()).toEqual({ error: 'This upload link has already been used' });
});

// Metadata record writes inside finish roll back with association writes.
test('storage metadata and bytes roll back with a failed attachment association', async () => {
  await expect(edit(owner, async (_ctx, tx) => {
    await tx.unsafe(`insert into ${schema}.files(id,content,content_type,size) values('rollback',$1,'application/pdf',1)`, [Buffer.from([1])]);
    await recordUpload({ path: 'rollback', store: 'postgres', key: 'rollback', workspaceId: ws, owner: ownerId, contentType: 'application/pdf', size: 1, sha256: 'unused' });
    throw new Error('ACL refused');
  })).rejects.toThrow('ACL refused');
  expect((await sql.unsafe(`select count(*)::int as count from ${schema}.files`))[0].count).toBe(0);
  expect((await sql.unsafe(`select count(*)::int as count from ${schema}.documents where tbl='_storage'`))[0].count).toBe(0);
});

test('device and run credentials revalidate revoked keys and preserve the current run seal', async () => {
  const { file } = await uploaded();
  const tokenHash = hex('device-secret'); const runHash = hex('run-secret');
  const { keyId, agentId, runId } = await edit(owner, async ctx => {
    const keyId = await ctx.db.insert('apiKeys', { workspaceId: ws, label: 'Device', tokenHash, hint: 'test', perms: ALL_EDIT, createdBy: ownerId, revoked: false });
    const agentId = await ctx.db.insert('members', { workspaceId: ws, kind: 'agent', name: 'agent@test', role: 'member', agent: { runtime: 'local', createdBy: ownerId, keyId } });
    await ctx.db.insert('grants', { workspaceId: ws, memberId: agentId, perms: ALL_EDIT });
    const runId = await ctx.db.insert('runs', { workspaceId: ws, agentId, requestedBy: viewerId, starterId: viewerId, accountableStarterIds: [viewerId], deviceKeyId: keyId, prompt: 'Read source', status: 'running', heartbeatAt: Date.now(), tokenHash: runHash, releaseHash: hex('release'), heldOn: keyId, foreignHold: true, expiresAt: Date.now() + 60_000 });
    await ctx.db.patch('folders', folderId, { restrictedTo: [viewerId, agentId] });
    return { keyId, agentId, runId };
  });
  const rows = await sql.unsafe(`select doc->>'path' as path from ${schema}.documents where id=$1`, [file.storageId]);
  const signFor = (hash: string, agent = 'agent@test') => fileStorage(sql, schema, secret).publicUrl(String(rows[0].path), file.storageId, { identity: null, credential: { tokenHash: hash, agent } });
  const deviceUrl = signFor(tokenHash); const runUrl = signFor(runHash, '');
  expect((await download(deviceUrl)).status).toBe(200); expect((await download(runUrl)).status).toBe(200);
  expect((await download(signFor(runHash, 'other-agent'))).status).toBe(403);
  await edit(owner, async ctx => { await ctx.db.patch('folders', folderId, { restrictedTo: [agentId] }); return null; });
  // Agent remains listed, but its current run starter is excluded: neither key nor
  // run token can shed that narrowing by following an already-issued URL.
  expect((await download(deviceUrl)).status).toBe(403); expect((await download(runUrl)).status).toBe(403);
  await edit(owner, async ctx => { await ctx.db.patch('folders', folderId, { restrictedTo: [viewerId, agentId] }); await ctx.db.patch('runs', runId, { status: 'done', endedAt: Date.now(), releasedAt: Date.now() }); return null; });
  expect((await download(deviceUrl)).status).toBe(200); expect((await download(runUrl)).status).toBe(403);
  await edit(owner, async ctx => { await ctx.db.patch('apiKeys', keyId, { revoked: true }); return null; });
  expect((await download(deviceUrl)).status).toBe(403);
});

test('OAuth download URLs obey human grants and revocation; read-only grants cannot upload', async () => {
  const { file } = await uploaded(); const tokenHash = hex('oauth-token');
  const grantId = await edit(owner, async ctx => {
    const me = await ctx.db.get('members', viewerId);
    const grantId = await ctx.db.insert('mcpGrants', { clientId: 'test-client', userId: me.userId, memberId: viewerId, workspaceId: ws, scope: 'read', resource: 'https://atlas.test/api/mcp', createdAt: Date.now() });
    await ctx.db.insert('mcpTokens', { tokenHash, grantId, kind: 'access', expiresAt: Date.now() + 60_000, family: 'test-family' });
    return grantId;
  });
  const context: StorageContext = { identity: null, credential: { tokenHash, agent: '', mcp: true } };
  const rows = await sql.unsafe(`select doc->>'path' as path from ${schema}.documents where id=$1`, [file.storageId]);
  const signed = fileStorage(sql, schema, secret).publicUrl(String(rows[0].path), file.storageId, context);
  expect((await download(signed)).status).toBe(200);
  const startRequest = () => new Request('https://atlas.test/api/attachments/start', { method: 'POST', headers: { authorization: 'Bearer oauth-token' }, body: JSON.stringify({ docId, name: 'denied', contentType: 'application/pdf', size: 0, sha256: hex('') }) });
  const oauthDeps = { ...deps(), authenticate: async () => context };
  expect((await handleAttachment(startRequest(), oauthDeps))?.status).toBe(403);
  await edit(owner, async ctx => { await ctx.db.patch('mcpGrants', grantId, { scope: 'write' }); return null; });
  expect((await handleAttachment(startRequest(), oauthDeps))?.status).toBe(200);
  await edit(owner, async ctx => { await ctx.db.patch('mcpGrants', grantId, { revokedAt: Date.now() }); return null; });
  expect((await download(signed)).status).toBe(403);
  expect((await handleAttachment(startRequest(), oauthDeps))?.status).toBe(403);
});

test('archived attachment bytes stay readable and exportable under their current document ACL', async () => {
  const { file } = await uploaded(undefined, 'viewer');
  await runAction(newRoot(owner), { component: '', udfPath: 'docsNode:seed' }, { docId, markdown: 'Archived source' });
  await edit(owner, async ctx => { await ctx.db.patch('docs', docId, { archived: true }); return null; });
  const downloadResponse = await download(file.url); expect(downloadResponse.status).toBe(200);
  expect(Buffer.from(await downloadResponse.arrayBuffer())).toEqual(Buffer.from('private binary attachment'));
  const metadata = await query(viewer, 'filesAccess:read', { storageId: file.storageId });
  expect(metadata).toMatchObject({ storageId: file.storageId, name: 'private.pdf' });
  const attachments = await query(viewer, 'filesAccess:list', { docId });
  expect(attachments).toMatchObject([{ storageId: file.storageId }]);
  const archive = await runAction(newRoot(viewer), { component: '', udfPath: 'knowledge:exportPage' }, { docId });
  expect(archive.doc.archived).toBe(true);
  expect(archive.attachments).toMatchObject([{ storageId: file.storageId, name: 'private.pdf', size: file.size }]);
  const upload = await request('/api/attachments/start', 'viewer', { method: 'POST', body: JSON.stringify({ docId, name: 'new', contentType: 'application/pdf', size: 0, sha256: hex('') }) }); expect(upload.status).toBe(404);
  // Archival is not an authorization grant: later folder exclusion revokes the
  // old URL and public metadata exactly as it does for an active document.
  await edit(owner, async ctx => { await ctx.db.patch('folders', folderId, { restrictedTo: [] }); return null; });
  expect((await download(file.url)).status).toBe(403);
  expect(await query(viewer, 'filesAccess:read', { storageId: file.storageId })).toBeNull();
  await expect(runAction(newRoot(viewer), { component: '', udfPath: 'knowledge:exportPage' }, { docId })).rejects.toThrow(/cannot read/);
});

test('copying a pasted attachment checks both pages and gives the destination its own bytes and claim', async () => {
  const bytes = Buffer.from('pasted image bytes');
  const { file } = await uploaded(bytes);
  const copy = (as: Identity, to: Id<'docs'>) =>
    runMutation(newRoot(as), { component: '', udfPath: 'filesAccess:copy' }, { docId: to, storageId: file.storageId });
  expect(await copy(owner, docId)).toBe(file.storageId);
  await expect(copy(outsider, otherDocId)).rejects.toThrow('No access to that workspace');
  await expect(copy(outsider, foreignDocId)).rejects.toThrow('No access to that file');
  await edit(owner, async ctx => { await ctx.db.patch('folders', folderId, { restrictedTo: [] }); return null; });
  await expect(copy(viewer, otherDocId)).rejects.toThrow('No access to that file');
  await edit(owner, async ctx => { await ctx.db.patch('folders', folderId, { restrictedTo: undefined }); return null; });
  const copied = await copy(viewer, otherDocId);
  expect(copied).not.toBe(file.storageId);
  expect(await query(owner, 'filesAccess:list', { docId })).toMatchObject([{ storageId: file.storageId }]);
  const attachments = await query(viewer, 'filesAccess:list', { docId: otherDocId });
  expect(attachments).toMatchObject([{ storageId: copied, name: file.name, size: file.size }]);
  await runMutation(newRoot(owner), { component: '', udfPath: 'filesAccess:detach' }, { docId, storageId: file.storageId });
  const response = await download(attachments[0].url);
  expect(response.status).toBe(200);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
});

test('a Files property of a row keeps its attachment until the cell is cleared', async () => {
  const mutate = (udfPath: string, args: Record<string, unknown>) =>
    runMutation(newRoot(owner), { component: '', udfPath }, args);
  const databaseId = await mutate('databases:create', {
    workspaceId: ws, name: 'Files',
    properties: [{ id: 'title', name: 'Name', type: 'title' }, { id: 'files', name: 'Files', type: 'files' }],
  });
  const { ids: [rowId] } = await mutate('databases:rowsAdd', { databaseId, rows: [{ title: 'Item' }] });
  const pageId = await mutate('databases:ensurePage', { databaseId, rowId });
  const { file } = await uploaded(undefined, 'owner', pageId);
  const detach = () => mutate('filesAccess:detach', { docId: pageId, storageId: file.storageId });
  await mutate('databases:appendFiles', { databaseId, rowId, propertyId: 'files', storageIds: [file.storageId] });
  await expect(detach()).rejects.toThrow('A Files property of this row still lists that file. Remove it there first.');
  expect((await download(file.url)).status).toBe(200);
  await mutate('databases:rowsUpdate', { databaseId, edits: [{ rowId, values: { files: [] } }] });
  expect(await detach()).toBeNull();
  expect((await download(file.url)).status).not.toBe(200);
});

test('attachments kept for revision reads leave room at the active attachment limit', async () => {
  const { file } = await uploaded();
  await edit(owner, async ctx => {
    await ctx.db.insert('docRevisions', { docId, workspaceId: ws, revision: 1, markdown: `![](atlas://file/${file.storageId})`, createdBy: ownerId, createdAt: Date.now(), kind: 'edit' });
    for (let i = 0; i < 499; i++) {
      const path = `active-${i}`;
      const storageId = await recordUpload({ path, store: 'postgres', key: path, workspaceId: ws, owner: ownerId, contentType: 'application/pdf', size: 1, sha256: 'unused' }) as Id<'_storage'>;
      await ctx.db.insert('docMedia', { docId, workspaceId: ws, storageId, createdBy: ownerId, name: 'active.pdf', size: 1, contentType: 'application/pdf' });
    }
  });
  await runMutation(newRoot(owner), { component: '', udfPath: 'filesAccess:detach' }, { docId, storageId: file.storageId });
  const attach = (storageId: Id<'_storage'>) => runMutation(newRoot(owner), { component: '', udfPath: 'filesAccess:attach' }, { docId, storageId, name: 'new.pdf' });
  const fresh = await legacyUpload(ownerId, ws);
  await expect(attach(fresh)).resolves.toMatchObject({ storageId: fresh });
  await expect(attach(await legacyUpload(ownerId, ws))).rejects.toThrow('Document has too many attachments');
  expect((await download(file.url)).status).toBe(200);
});

test('purging a page keeps a shared file within the original access scope', async () => {
  const { file: shared } = await uploaded();
  const { file: onlyHere } = await uploaded();
  const { file: foreign } = await uploaded();
  const image = (id: string) => `![](atlas://file/${id})`;
  await edit(owner, async ctx => {
    await ctx.db.patch('folders', folderId, { restrictedTo: [] });
    await ctx.db.patch('docs', docId, { archived: true, markdown: [shared, onlyHere, foreign].map(f => image(f.storageId)).join('\n') });
    await ctx.db.patch('docs', otherDocId, { markdown: image(shared.storageId) });
    await ctx.db.patch('docs', foreignDocId, { markdown: image(foreign.storageId) });
  });
  expect(await query(viewer, 'filesAccess:read', { storageId: shared.storageId })).toBeNull();
  expect((await download(shared.url)).status).toBe(200);
  const result = await edit(owner, ctx => purge(ctx, { kind: 'doc', id: docId }));
  expect(result.done).toBe(true);
  expect(result.removed.files).toBe(2);
  const kept = await query(owner, 'filesAccess:read', { storageId: shared.storageId });
  expect(kept).toMatchObject({ storageId: shared.storageId });
  expect((await download(kept.url)).status).toBe(200);
  expect(await query(viewer, 'filesAccess:read', { storageId: shared.storageId })).toBeNull();
  expect(await query(outsider, 'filesAccess:read', { storageId: foreign.storageId })).toBeNull();
  await edit(owner, async (ctx: MutationCtx) => {
    const claim = await ctx.db.query('docMedia').withIndex('by_storageId', q => q.eq('storageId', shared.storageId)).unique();
    expect(claim?.docId).toBe(otherDocId);
    expect(await ctx.db.system.get('_storage', onlyHere.storageId)).toBeNull();
    expect(await ctx.db.system.get('_storage', foreign.storageId)).toBeNull();
  });
});

test('workspace purge advances past files independently claimed by another workspace', async () => {
  const { file: shared } = await uploaded();
  const { file: foreign } = await uploaded();
  await edit(owner, async (ctx: MutationCtx) => {
    const claim = await ctx.db.query('docMedia').withIndex('by_storageId', q => q.eq('storageId', shared.storageId)).unique();
    await ctx.db.patch('docMedia', claim!._id, { docId: foreignDocId, workspaceId: foreignWs, createdBy: outsiderId });
    await ctx.db.patch('docs', foreignDocId, { markdown: [shared, foreign].map(f => `![](atlas://file/${f.storageId})`).join('\n') });
  });
  const kept = await query(outsider, 'filesAccess:read', { storageId: shared.storageId });
  expect((await download(kept.url)).status).toBe(200);
  const root = newRoot(owner);
  const result = await runStorageMutation(root, ctx => purge(ctx, { kind: 'workspace', id: ws }, { budget: { left: 2 } }));
  expect(result.done).toBe(false);
  await Promise.all(root.background);
  expect((await download(kept.url)).status).toBe(200);
  expect(await query(outsider, 'filesAccess:read', { storageId: foreign.storageId })).toBeNull();
  await edit(owner, async ctx => {
    expect(await ctx.db.get('workspaces', ws)).toBeNull();
    expect(await ctx.db.system.get('_storage', foreign.storageId)).toBeNull();
    const meta = await ctx.db.system.get('_storage', shared.storageId);
    expect(meta).toMatchObject({ workspaceId: foreignWs });
    expect(meta).not.toHaveProperty('owner');
  });
});

test('purging an active row keeps its shared page file across a continuation', async () => {
  const mutate = (name: string, args: Record<string, unknown>) =>
    runMutation(newRoot(owner), { component: '', udfPath: name }, args);
  const databaseId = await mutate('databases:create', { workspaceId: ws, name: 'Database', projectId, folderId });
  const { ids: [rowId] } = await mutate('databases:rowsAdd', { databaseId, rows: [{ title: 'Row' }] });
  const { file } = await uploaded();
  await edit(owner, async ctx => {
    await ctx.db.patch('databaseRows', rowId, { pageId: docId });
    await ctx.db.patch('docs', docId, { databaseRowId: rowId });
    await ctx.db.patch('docs', otherDocId, { markdown: `![](atlas://file/${file.storageId})` });
    for (let revision = 1; revision <= 500; revision++)
      await ctx.db.insert('docRevisions', { docId, workspaceId: ws, revision, markdown: '', createdBy: ownerId, createdAt: Date.now(), kind: 'edit' });
  });
  expect(await query(viewer, 'filesAccess:read', { storageId: file.storageId })).toMatchObject({ storageId: file.storageId });
  const root = newRoot(owner);
  const first = await runStorageMutation(root, async (ctx: MutationCtx) => {
    const me = (await ctx.db.get('members', ownerId))!;
    const progress = await deleteForeverFor(ctx, me, { kind: 'row', id: rowId }, 'Row');
    // A folder can be deleted before the next batch of the row purge starts.
    await removeFolder(ctx, me, folderId);
    return progress;
  });
  expect(first).toEqual({ done: false });
  await Promise.all(root.background);
  await edit(owner, async ctx => { expect(await ctx.db.get('databaseRows', rowId)).toBeNull(); });
  expect(await query(viewer, 'filesAccess:read', { storageId: file.storageId })).toMatchObject({ storageId: file.storageId });
});

test.each([false, true])('folder deletion preserves a retained file audience (restricted = %s) until its project ends', async (restricted) => {
  const { file } = await uploaded();
  const canRead = () => query(viewer, 'filesAccess:read', { storageId: file.storageId });
  await edit(owner, async ctx => {
    if (restricted) await ctx.db.patch('folders', folderId, { restrictedTo: [] });
    await ctx.db.patch('docs', otherDocId, { markdown: `![](atlas://file/${file.storageId})` });
    await purge(ctx, { kind: 'doc', id: docId });
  });
  expect(!!await canRead()).toBe(!restricted);
  await runMutation(newRoot(owner), { component: '', udfPath: 'folders:remove' }, { folderId });
  expect(!!await canRead()).toBe(!restricted);
  expect((await download(file.url)).status).toBe(200);
  await edit(owner, async (ctx: MutationCtx) => {
    const claim = await ctx.db.query('docMedia').withIndex('by_storageId', q => q.eq('storageId', file.storageId)).unique();
    expect(claim?.retainedPlace).not.toHaveProperty('folderId');
    await purge(ctx, { kind: 'project', id: projectId });
    expect(await ctx.db.system.get('_storage', file.storageId)).toBeNull();
    expect(await ctx.db.get('docMedia', claim!._id)).toBeNull();
    expect(await ctx.db.get('docs', otherDocId)).not.toBeNull();
  });
});

test('workspace purge never grants access to an ambiguous file as a claim disappears', async () => {
  const { file } = await uploaded();
  await edit(owner, async ctx => {
    await ctx.db.insert('docMedia', {
      docId: foreignDocId, workspaceId: foreignWs, storageId: file.storageId,
      createdBy: outsiderId, name: file.name, size: file.size, contentType: file.contentType,
    });
  });
  const read = () => query(outsider, 'filesAccess:read', { storageId: file.storageId });
  expect(await read()).toBeNull();
  const root = newRoot(owner);
  const first = await runStorageMutation(root, ctx => purge(ctx, { kind: 'workspace', id: ws }, { budget: { left: 2 } }));
  expect(first.done).toBe(false);
  await Promise.all(root.background);
  expect(await read()).toBeNull();
  await edit(outsider, async ctx => {
    expect(await ctx.db.system.get('_storage', file.storageId)).toBeNull();
    expect(await ctx.db.get('docs', foreignDocId)).not.toBeNull();
  });
});

test('workspace purge preserves an archived board’s independent claim but only restoration gives access', async () => {
  const { file } = await uploaded();
  const boardId = await edit(owner, async (ctx: MutationCtx) => {
    const board = await ctx.db.insert('boards', { workspaceId: foreignWs, name: 'Board', theme: 'paper', board: '{}', snapshotAt: 0, createdBy: outsiderId, updatedBy: outsiderId, updatedAt: Date.now(), archived: true });
    const claim = await ctx.db.query('docMedia').withIndex('by_storageId', q => q.eq('storageId', file.storageId)).unique();
    await ctx.db.delete('docMedia', claim!._id);
    await ctx.db.insert('boardMedia', { boardId: board, storageId: file.storageId, name: 'image.png' });
    return board;
  });
  const read = () => query(outsider, 'filesAccess:read', { storageId: file.storageId });
  expect(await read()).toBeNull();
  await edit(owner, ctx => purge(ctx, { kind: 'workspace', id: ws }));
  expect(await read()).toBeNull();
  await edit(outsider, async ctx => {
    expect(await ctx.db.system.get('_storage', file.storageId)).toMatchObject({ workspaceId: foreignWs });
    await ctx.db.patch('boards', boardId, { archived: false });
  });
  const kept = await read();
  expect((await download(kept.url)).status).toBe(200);
});

test.each(['detach', 'purge'])('%s ignores external and literal file-like references', async action => {
  const { file } = await uploaded();
  const id = file.storageId;
  const external = `https://example.com/api/storage/image?storageId=${id}`;
  await edit(owner, async ctx => {
    await ctx.db.patch('docs', otherDocId, { markdown: `![external](${external})\n\n\`atlas://file/${id}\`` });
    await ctx.db.insert('docRevisions', {
      docId: otherDocId, workspaceId: ws, revision: 1, createdBy: ownerId, createdAt: Date.now(), kind: 'edit',
      blocks: [{ type: 'image', props: { url: external } }],
    });
  });
  if (action === 'purge') await edit(owner, ctx => purge(ctx, { kind: 'doc', id: docId }));
  else await runMutation(newRoot(owner), { component: '', udfPath: 'filesAccess:detach' }, { docId, storageId: id });
  expect(await query(owner, 'filesAccess:read', { storageId: id })).toBeNull();
  expect((await download(file.url)).status).toBe(403);
});

test('purge keeps a real URL in pending blocks after URL whitespace normalisation', async () => {
  const { file } = await uploaded();
  const id = file.storageId;
  const url = `https://atlas.test/api/storage/image?storageId=${id.slice(0, 2)}\t${id.slice(2)}`;
  const content = JSON.stringify(blocksNode([{ type: 'image', props: { url } }]).toJSON());
  await edit(owner, async (ctx: MutationCtx) => {
    await initializeDocument(ctx, otherDocId, ownerId, content, 'legacy content', 'restore');
    await ctx.db.patch('docs', otherDocId, { markdown: '', blocks: [] });
    for await (const revision of ctx.db.query('docRevisions').withIndex('by_docId_and_revision', q => q.eq('docId', otherDocId)))
      await ctx.db.delete('docRevisions', revision._id);
    await ctx.db.insert('docEdits', { docId: otherDocId, workspaceId: ws, memberId: ownerId, fromVersion: 0 });
    await purge(ctx, { kind: 'doc', id: docId });
  });
  expect(await query(owner, 'filesAccess:read', { storageId: id })).toMatchObject({ storageId: id });
  expect((await download(file.url)).status).toBe(200);
});

test('a legacy Markdown reference link keeps a file after detachment', async () => {
  const { file } = await uploaded();
  const id = file.storageId;
  const escapedId = `&#${id.charCodeAt(0)};${id.slice(1)}`;
  await edit(owner, ctx => ctx.db.patch('docs', otherDocId, { markdown: `[Open the file][download]\n\n[download]: atlas://file/${escapedId}` }));
  await runMutation(newRoot(owner), { component: '', udfPath: 'filesAccess:detach' }, { docId, storageId: id });
  expect((await download(file.url)).status).toBe(200);
});

test('a stored file is sent under its own type only when it is a picture, a sound or a video', async () => {
  // Each upload holds different bytes, so none is stored as another's copy.
  let n = 0;
  const bytes = () => Buffer.from(`<script>parent.fetch("/api/auth/token")</script>${n++}`);
  const sent = async (contentType: string) => {
    const { file } = await uploaded(bytes(), 'owner', docId, contentType);
    // The uploader's type stays in the metadata, for the UI.
    expect(file.contentType).toBe(contentType.toLowerCase());
    const response = await download(file.url);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toBe(STORED_FILE_CSP);
    return { type: response.headers.get('content-type'), disposition: response.headers.get('content-disposition') ?? '' };
  };
  for (const type of ['text/javascript', 'application/javascript', 'text/html', 'text/css', 'application/json',
    'text/xml', 'application/xhtml+xml', 'application/pdf', 'text/javascript; charset=utf-8', 'Text/JavaScript', 'application/x-unknown']) {
    const got = await sent(type);
    expect(got.type, type).toBe('application/octet-stream');
    expect(got.disposition, type).toMatch(/^attachment;/);
  }
  for (const type of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) {
    expect(await sent(type), type).toMatchObject({ type, disposition: expect.stringMatching(/^inline;/) });
  }
  expect(await sent('image/png; charset=x')).toMatchObject({ type: 'image/png', disposition: expect.stringMatching(/^inline;/) });
  for (const type of ['image/avif', 'image/bmp', 'video/mp4', 'video/webm', 'audio/mpeg', 'audio/wav']) {
    expect(await sent(type), type).toMatchObject({ type, disposition: expect.stringMatching(/^attachment;/) });
  }
  // An SVG is sent as itself, so an <img> draws it, but as an attachment: opened from its link it downloads.
  for (const type of ['image/svg+xml', 'IMAGE/SVG+XML', 'image/svg+xml; charset=utf-8']) {
    expect(await sent(type), type).toEqual({ type: 'image/svg+xml', disposition: expect.stringMatching(/^attachment;/) });
  }

  // A type stored in another case, as an older upload may have it, is read the same way.
  const { file } = await uploaded(bytes(), 'owner', docId, 'image/png');
  await sql.unsafe(`update ${schema}.documents set doc = jsonb_set(doc, '{contentType}', '"IMAGE/PNG"') where tbl = '_storage' and id = $1`, [file.storageId]);
  const mixed = await download(file.url);
  expect(mixed.headers.get('content-type')).toBe('image/png');

  // A part of a file is sent the same way.
  const script = await uploaded(bytes(), 'owner', docId, 'text/javascript');
  const part = await serveFile(sql, schema, pathOf(script.file.url), new Request(script.file.url, { headers: { range: 'bytes=0-7' } }), secret);
  expect(part.status).toBe(206);
  expect(part.headers.get('content-type')).toBe('application/octet-stream');
}, 60_000);

test('the type a stored file is sent as', () => {
  const bytes = { type: 'application/octet-stream', inline: false };
  for (const stored of ['text/javascript', 'text/html', 'text/css', 'application/ecmascript', 'text/xml',
    'image/svg', 'image/svg+xml/x', 'image/svgxml', 'image/png/x', 'image/pngx', ' image/png', 'image\\png', '', null, undefined, 42]) {
    expect(servedAs(stored), String(stored)).toEqual(bytes);
  }
  expect(servedAs('IMAGE/PNG')).toEqual({ type: 'image/png', inline: true });
  expect(servedAs('image/jpeg;q=1')).toEqual({ type: 'image/jpeg', inline: true });
  expect(servedAs('image/webp \t; x')).toEqual({ type: 'image/webp', inline: true });
  expect(servedAs('Video/MP4; codecs="avc1"')).toEqual({ type: 'video/mp4', inline: false });
  expect(servedAs('audio/flac')).toEqual({ type: 'audio/flac', inline: false });
  // An SVG: its own type, never in place.
  for (const stored of ['image/svg+xml', 'Image/SVG+XML', 'image/svg+xml; charset=utf-8']) {
    expect(servedAs(stored), stored).toEqual({ type: 'image/svg+xml', inline: false });
  }
  // Every type sent as itself: pictures shown in place, sounds and videos to play.
  for (const type of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) expect(servedAs(type)).toEqual({ type, inline: true });
  for (const type of [
    'image/avif', 'image/bmp', 'image/svg+xml', 'video/mp4', 'video/webm', 'video/ogg', 'video/quicktime', 'video/x-m4v', 'video/3gpp',
    'video/x-matroska', 'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/wav',
    'audio/x-wav', 'audio/wave', 'audio/ogg', 'audio/webm', 'audio/flac', 'audio/x-flac', 'audio/aiff',
    'audio/x-aiff',
  ]) {
    expect(servedAs(type)).toEqual({ type, inline: false });
  }
});
