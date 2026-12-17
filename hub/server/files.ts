// Private file storage and resumable attachment transport. Metadata is on `_storage` documents in
// Postgres; the bytes go to R2 (server/blobs.ts). Every download still runs through the app's
// authorization: a link is only a signed pointer, and the bytes are streamed by this server.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { ConvexError } from 'convex/values';
import type { Id } from '../convex/_generated/dataModel';
import { attachmentName, attachFile, uploadTarget } from '../convex/filesAccess';
import { MEDIA_TABLES } from '../convex/lib/media';
import { newRoot, recordUpload, runQuery, runStorageMutation, type Storage, type StorageContext, type Tx, type UploadGrant } from './engine/runtime';
import { base64OfHex, createBlobs, hexOfBase64, noteBlob, reserveStorage, storedFileOf, type Blobs, type Db, type Source, type StoredFile } from './blobs';

const SMALL_MAX_BYTES = 4 * 1024 * 1024;
export const ATTACHMENT_CHUNK_BYTES = 1024 * 1024;
export const ATTACHMENT_MAX_BYTES = 100 * 1024 * 1024;
const UPLOAD_TTL_MS = 60 * 60_000;
export const DOWNLOAD_TTL_MS = 5 * 60_000;
/** Bytes no metadata row claims after this long are swept, as are their objects. */
export const ORPHAN_AFTER_MS = 24 * 60 * 60_000;
/* Links expire at the end of a 5-minute window rather than 5 minutes from now, so one
   reader gets the same URL for a file within the window and the browser can cache it. */
export const LINK_WINDOW_MS = 5 * 60_000;
const linkExpiry = () => Math.ceil((Date.now() + DOWNLOAD_TTL_MS) / LINK_WINDOW_MS) * LINK_WINDOW_MS;
const privateHeaders = { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...privateHeaders, 'content-type': 'application/json' } });
const digest = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const constantEqual = (a: string, b: string) => { const x = Buffer.from(a); const y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const sign = (secret: string, purpose: string, payload: string) => createHmac('sha256', secret).update(`${purpose}:${payload}`).digest('base64url');

export function publicOrigin(): string {
  if (process.env.ATLAS_PUBLIC_URL) return process.env.ATLAS_PUBLIC_URL.replace(/\/+$/, '');
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return 'http://localhost:5173';
}

function minimalContext(context?: StorageContext): StorageContext {
  const identity = context?.identity;
  return {
    identity: identity ? { issuer: identity.issuer, subject: identity.subject, tokenIdentifier: identity.tokenIdentifier } : null,
    ...(context?.credential ? { credential: { tokenHash: context.credential.tokenHash, agent: context.credential.agent, ...(context.credential.mcp ? { mcp: true } : {}), ...(context.credential.grant ? { grant: context.credential.grant } : {}) } } : {}),
  };
}
function callerRoot(context: StorageContext) {
  const root = newRoot(context.identity); root.credential = context.credential; return root;
}

/** Errors the file routes answer with a status: `FileError` here, `ConvexError` codes from the engine and blobs. */
class FileError extends Error { constructor(message: string, readonly status: number) { super(message); } }
const CODE_STATUS: Record<string, number> = { not_found: 404, bad_request: 400, quota_exceeded: 413, storage_full: 507, unavailable: 503 };

/** What an upload capability's signature covers. A grant covers its nonce, target, owner and workspace too. */
function uploadPayload(exp: string, nonce: string, grant: UploadGrant): string {
  return [exp, nonce, grant.target, grant.owner, grant.workspace].join('|');
}

export function fileStorage(sql: Db, schema: string, secret: string, blobs: Blobs = createBlobs(sql, schema, null)): Storage {
  return {
    async uploadUrl(grant: UploadGrant) {
      // Bound to its target, owner and workspace; claimed once (see handleUpload).
      const exp = String(Date.now() + UPLOAD_TTL_MS);
      const nonce = randomBytes(24).toString('base64url');
      const sig = sign(secret, 'upload', uploadPayload(exp, nonce, grant));
      const query = new URLSearchParams({ exp, nonce, target: grant.target, owner: grant.owner, workspace: grant.workspace, sig });
      return `${publicOrigin()}/api/storage/upload?${query.toString()}`;
    },
    publicUrl(path, storageId, context) {
      // Hashes in this payload are never usable as an API credential. Only this signed,
      // scoped download endpoint carries them into an internal authorization query.
      const payload = Buffer.from(JSON.stringify({ v: 1, path, storageId: storageId ?? '', exp: linkExpiry(), ...minimalContext(context) })).toString('base64url');
      return `${publicOrigin()}/api/storage/${encodeURIComponent(path)}?storageId=${encodeURIComponent(storageId ?? '')}&token=${payload}.${sign(secret, 'download', payload)}`;
    },
    async remove(db, file) {
      await dropBytes(db, schema, file);
    },
    async copy(db, files, workspaceId, onRollback) {
      await reserveStorage(db, schema, blobs, workspaceId, files.reduce((size, file) => size + file.size, 0));
      const target = blobs.driver(blobs.write);
      const copies = [];
      try {
        for (const file of files) {
          if (!await blobs.driver(file.store).head(file.key, db)) throw missingCopySource();
        }
        for (const file of files) {
          const fileId = randomUUID(); const key = target.key(fileId, workspaceId);
          const info = { size: file.size, sha256: hexOfBase64(file.sha256), contentType: file.contentType ?? 'application/octet-stream' };
          if (target.store === 'r2') {
            await sql.begin('read write', (tx) => noteBlob(tx, schema, 'upload', key, fileId, workspaceId));
            onRollback?.(async () => { await settleObjectUpload(sql, schema, blobs, key, fileId); });
          }
          if (target.store === file.store) await target.copy(db, file.key, key, info);
          else await target.put(db, key, await blobs.driver(file.store).open(file.key, file.size, { start: 0, end: file.size - 1 }), info);
          copies.push({ path: fileId, store: target.store, key });
        }
      } catch (error) {
        if (error instanceof ConvexError && error.data?.code === 'not_found') throw missingCopySource();
        throw error;
      }
      return copies;
    },
  };
}
export const filesStorage = fileStorage;

/** Remove a file's bytes in the caller's transaction. R2 objects go via a `delete` note the sweep carries out. */
async function dropBytes(db: Tx, schema: string, file: StoredFile): Promise<void> {
  if (file.store === 'postgres') await db.unsafe(`delete from ${schema}.files where id = $1`, [file.key]);
  else await noteBlob(db, schema, 'delete', file.key, file.path, file.workspaceId);
}

async function boundedBody(req: Request, limit: number): Promise<Buffer> {
  const declared = req.headers.get('content-length');
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > limit)) throw new FileError('Request body too large', 413);
  const reader = req.body?.getReader(); if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read(); if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > limit) { await reader.cancel(); throw new FileError('Request body too large', 413); }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, bytes);
}

/**
 * Write a new file's bytes and metadata inside `tx`. The bytes' intent is recorded first (see
 * noteBlob), so a rollback leaves nothing the sweep cannot find.
 */
async function storeNew(tx: Tx, sql: Db, schema: string, blobs: Blobs, f: { workspaceId: string; owner: string; size: number; sha256: string; contentType: string; uploadId?: string; grant?: UploadGrant }, source: Source): Promise<string> {
  await reserveStorage(tx, schema, blobs, f.workspaceId, f.size, f.uploadId);
  const driver = blobs.driver(blobs.write);
  const fileId = randomUUID(); const key = driver.key(fileId, f.workspaceId);
  if (driver.store === 'r2') await sql.begin('read write', (tx) => noteBlob(tx, schema, 'upload', key, fileId, f.workspaceId));
  await driver.put(tx, key, source, { size: f.size, sha256: f.sha256, contentType: f.contentType });
  return recordUpload({
    path: fileId, store: driver.store, key, workspaceId: f.workspaceId, owner: f.owner,
    size: f.size, sha256: base64OfHex(f.sha256), contentType: f.contentType, ...(f.grant ? { grant: f.grant } : {}),
  });
}

export async function handleUpload(sql: Db, schema: string, secret: string, req: Request, blobs: Blobs = createBlobs(sql, schema, null)): Promise<Response> {
  const url = new URL(req.url); const exp = url.searchParams.get('exp') ?? ''; const sig = url.searchParams.get('sig') ?? '';
  const nonce = url.searchParams.get('nonce') ?? '';
  const grant = { target: url.searchParams.get('target') ?? '', owner: url.searchParams.get('owner') ?? '', workspace: url.searchParams.get('workspace') ?? '' };
  const grantOk = /^[A-Za-z0-9_-]{20,64}$/.test(nonce) && [grant.target, grant.owner, grant.workspace].every((v) => /^[A-Za-z0-9_-]{1,80}$/.test(v));
  if (!/^\d+$/.test(exp) || !grantOk || !constantEqual(sig, sign(secret, 'upload', uploadPayload(exp, nonce, grant))) || Number(exp) <= Date.now() || Number(exp) > Date.now() + UPLOAD_TTL_MS) return json({ error: 'Upload link expired' }, 403);
  try {
    const body = await boundedBody(req, SMALL_MAX_BYTES);
    const contentType = validContentType(req.headers.get('content-type') ?? 'application/octet-stream');
    // Single use. The nonce is claimed before any bytes are written and stays claimed, even if the write fails.
    const claimed = await sql.begin('read write', (tx) => tx.unsafe(`insert into ${schema}.file_upload_nonces (nonce) values ($1) on conflict do nothing returning nonce`, [nonce]));
    if (!claimed.length) throw new FileError('This upload link has already been used', 403);
    const storageId = await runStorageMutation(newRoot(null), (_ctx, tx) => storeNew(tx, sql, schema, blobs, {
      workspaceId: grant.workspace, owner: grant.owner, size: body.length, sha256: digest(body), contentType, grant,
    }, body));
    return json({ storageId });
  } catch (e) { return fileError(e); }
}

/** Parse one `bytes=` range. Null means serve the whole file; 'unsatisfiable' is a 416. */
export function byteRange(header: string | null, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (size === 0) return 'unsatisfiable';
  if (m[1] === '') {
    const n = Number(m[2]); if (n === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]); const last = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start >= size || (m[2] !== '' && Number(m[2]) < start)) return 'unsatisfiable';
  return { start, end: last };
}

export async function serveFile(sql: Db, schema: string, path: string, req?: Request, secret?: string, blobs: Blobs = createBlobs(sql, schema, null)): Promise<Response> {
  try {
    if (!req || !secret) throw new FileError('A private download link is required', 403);
    const url = new URL(req.url); const token = url.searchParams.get('token') ?? '';
    if (token.length > 8000) throw new FileError('Invalid download link', 403);
    const pieces = token.split('.');
    if (pieces.length !== 2 || !constantEqual(pieces[1], sign(secret, 'download', pieces[0]))) throw new FileError('Invalid download link', 403);
    const signed = JSON.parse(Buffer.from(pieces[0], 'base64url').toString()) as StorageContext & { v: number; path: string; storageId: string; exp: number };
    if (signed.v !== 1 || signed.path !== path || signed.storageId !== url.searchParams.get('storageId') || !Number.isSafeInteger(signed.exp) || signed.exp <= Date.now() || signed.exp > Date.now() + DOWNLOAD_TTL_MS + LINK_WINDOW_MS) throw new FileError('Download link expired', 403);
    const metadata = await runQuery(callerRoot(minimalContext(signed)), { component: '', udfPath: 'filesAccess:authorize' }, { storageId: signed.storageId, ...(signed.credential ? { credential: signed.credential } : {}) });
    if (!metadata) throw new FileError('No access to that file', 403);
    const rows = await sql.unsafe(`select doc from ${schema}.documents where tbl = '_storage' and id = $1 and doc->>'path' = $2`, [signed.storageId, path]) as unknown as { doc: Record<string, any> }[];
    if (!rows.length) return json({ error: 'Not found' }, 404);
    const file = storedFileOf(rows[0].doc);
    const size = file.size;
    const range = byteRange(req.headers.get('range'), size);
    if (range === 'unsatisfiable') return new Response(null, { status: 416, headers: { ...privateHeaders, 'content-range': `bytes */${size}` } });
    const window = range ?? { start: 0, end: size - 1 };
    const body = await blobs.driver(file.store).open(file.key, size, window);
    const served = servedAs(metadata.contentType);
    const name = attachmentName(String(metadata.name)).replace(/["\\]/g, '_').replace(/[^\x20-\x7e]/g, '_');
    // A stored file never changes; this link may be reused (by this browser only) until it expires.
    const cacheFor = Math.max(0, Math.floor((signed.exp - Date.now()) / 1000));
    return new Response(body, {
      status: range ? 206 : 200,
      headers: {
        ...privateHeaders,
        'cache-control': `private, max-age=${cacheFor}`,
        'accept-ranges': 'bytes',
        'content-security-policy': STORED_FILE_CSP,
        'content-type': served.type,
        'content-length': String(window.end - window.start + 1),
        ...(range ? { 'content-range': `bytes ${window.start}-${window.end}/${size}` } : {}),
        'content-disposition': `${served.inline ? 'inline' : 'attachment'}; filename="${name}"; filename*=UTF-8''${encodeURIComponent(String(metadata.name))}`,
      },
    });
  } catch (e) { return fileError(e); }
}

function fileError(e: unknown): Response {
  if (e instanceof FileError) return json({ error: e.message }, e.status);
  const data = (e as { data?: { code?: string; message?: string } })?.data;
  if (data?.code) return json({ error: data.message ?? 'Attachment request denied', code: data.code }, CODE_STATUS[data.code] ?? 403);
  // Never log requests, bearer tokens or upload capabilities.
  return json({ error: 'Attachment request failed' }, 500);
}
function validContentType(value: string): string {
  if (value.length > 160 || Array.from(value).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) || !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:\s*;[^\r\n]*)?$/.test(value)) throw new FileError('Invalid content type', 400);
  return value.toLowerCase();
}

type Upload = { id: string; key_hash: string; owner_hash: string; doc_id: string; member_id: string; workspace_id: string; name: string; content_type: string; size: number; sha256: string; next_index: number; received_bytes: number; storage_id: string | null; expires_at: Date };
export type AttachmentDeps = {
  sql: Db; schema: string; secret: string;
  /** Verified WorkOS identity or device/run/OAuth credential. Never client-picked IDs. */
  authenticate: (req: Request) => Promise<StorageContext | null>;
  blobs?: Blobs;
};

export async function cleanupExpiredUploads(sql: Db, schema: string): Promise<void> {
  await sql.begin('read write', (tx) => tx.unsafe(`delete from ${schema}.file_uploads where id in (select id from ${schema}.file_uploads where expires_at <= now() order by expires_at limit 100)`));
}

/** The chunks of an unfinished upload, one at a time, so a whole file never has to sit in memory. */
async function* chunksOf(tx: Tx, schema: string, uploadId: string, count: number): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < count; i++) {
    const rows = await tx.unsafe(`select content from ${schema}.file_upload_chunks where upload_id = $1 and chunk_index = $2`, [uploadId, i]) as unknown as { content: Buffer }[];
    if (!rows[0]) throw new FileError('Upload is incomplete', 409);
    yield rows[0].content;
  }
}

/**
 * The sweep: deletes unclaimed metadata older than a day (and its bytes), the bytes of deletions
 * recorded in `file_blobs`, uploads that never got their metadata, and expired upload links.
 * Each step handles a small batch, so a run stays well inside the cron's time limit.
 */
export async function sweepFiles(sql: Db, schema: string, blobs: Blobs, batch = 50): Promise<{ released: number; objectsRemoved: number; intentsCleared: number }> {
  const cutoff = Date.now() - ORPHAN_AFTER_MS;
  const unclaimed = MEDIA_TABLES.map((t) => `not exists (select 1 from ${schema}.documents m where m.tbl = '${t}' and m.doc->'storageId' = to_jsonb(d.id))`).join(' and ');
  let released = 0; let objectsRemoved = 0; let intentsCleared = 0;

  // 1. Metadata nothing claims (no attachment, no board image) and older than a day.
  const stale = await sql.unsafe(`select d.id, d.doc from ${schema}.documents d where d.tbl = '_storage' and d.creation_time < $1 and ${unclaimed} order by d.creation_time limit $2`, [cutoff, batch]) as unknown as { id: string; doc: Record<string, any> }[];
  for (const row of stale) {
    try {
      const done = await sql.begin('isolation level serializable read write', async (tx) => {
        // Checked again inside the transaction: an attachment may have claimed it since the scan.
        const still = await tx.unsafe(`select d.id from ${schema}.documents d where d.id = $1 and d.tbl = '_storage' and ${unclaimed}`, [row.id]);
        if (!still.length) return false;
        await tx.unsafe(`delete from ${schema}.documents where id = $1`, [row.id]);
        await dropBytes(tx, schema, storedFileOf(row.doc));
        return true;
      });
      if (done) released++;
    } catch (e) { console.error('file sweep: could not release a file', e); }
  }

  // 2. Object removals committed with their metadata deletion.
  const deletes = await sql.unsafe(`select object_key, file_id from ${schema}.file_blobs where action = 'delete' order by created_at limit $1`, [batch]) as unknown as { object_key: string; file_id: string }[];
  for (const d of deletes) {
    try {
      await blobs.driver('r2').remove(d.object_key);
      await sql.begin('read write', (tx) => tx.unsafe(`delete from ${schema}.file_blobs where object_key = $1`, [d.object_key]));
      objectsRemoved++;
    } catch (e) { console.error('file sweep: could not remove an object', e); }
  }

  // 3. Uploads whose metadata never committed: remove their object, or clear the note if metadata exists.
  const uploads = await sql.unsafe(`select object_key, file_id from ${schema}.file_blobs where action = 'upload' and created_at < $1 order by created_at limit $2`, [new Date(cutoff), batch]) as unknown as { object_key: string; file_id: string }[];
  for (const u of uploads) {
    try {
      if (await settleObjectUpload(sql, schema, blobs, u.object_key, u.file_id)) objectsRemoved++;
      intentsCleared++;
    } catch (e) { console.error('file sweep: could not clear an upload', e); }
  }

  // 4. Upload links expire after an hour; their nonces are only needed for that long.
  await sql.begin('read write', (tx) => tx.unsafe(`delete from ${schema}.file_upload_nonces where created_at < now() - interval '2 hours'`));
  return { released, objectsRemoved, intentsCleared };
}

function missingCopySource() {
  return new ConvexError({ code: 'not_found', message: 'That file is no longer stored' });
}

/** Keep the durable upload intent if removing or checking a rolled back object fails. */
async function settleObjectUpload(sql: Db, schema: string, blobs: Blobs, key: string, path: string) {
  const committed = await sql.unsafe(`select 1 from ${schema}.documents where tbl = '_storage' and doc->>'path' = $1`, [path]);
  if (!committed.length) await blobs.driver('r2').remove(key);
  await sql.begin('read write', (tx) => tx.unsafe(`delete from ${schema}.file_blobs where object_key = $1`, [key]));
  return !committed.length;
}

export async function handleAttachment(req: Request, deps: AttachmentDeps): Promise<Response | null> {
  const path = new URL(req.url).pathname.replace(/\/+$/, '');
  if (!path.startsWith('/api/attachments/')) return null;
  try {
    const context = await deps.authenticate(req);
    if (!context || (!context.identity && !context.credential)) throw new FileError('Authentication required', 401);
    const trusted = minimalContext(context); const ownerHash = digest(JSON.stringify(trusted));
    const { sql, schema } = deps;
    const blobs = deps.blobs ?? createBlobs(sql, schema, null);
    if (path === '/api/attachments/start' && req.method === 'POST') {
      // Chunk and finish requests skip this; the cron also clears expired sessions.
      await cleanupExpiredUploads(sql, schema);
      const raw = await boundedBody(req, 16 * 1024); let a: Record<string, unknown>;
      try { a = JSON.parse(raw.toString()); } catch { throw new FileError('Invalid upload request', 400); }
      if (!a || Array.isArray(a) || typeof a.docId !== 'string' || typeof a.name !== 'string' || typeof a.contentType !== 'string' || typeof a.sha256 !== 'string' || !Number.isSafeInteger(a.size) || Number(a.size) < 0 || Number(a.size) > ATTACHMENT_MAX_BYTES) throw new FileError('Invalid upload request (100 MB maximum)', 400);
      const hash = /^[a-fA-F0-9]{64}$/.test(a.sha256) ? a.sha256.toLowerCase() : /^[A-Za-z0-9+/]{43}=$/.test(a.sha256) ? Buffer.from(a.sha256, 'base64').toString('hex') : '';
      if (!hash) throw new FileError('A SHA-256 digest is required', 400);
      const target = await runQuery(callerRoot(trusted), { component: '', udfPath: 'filesAccess:canUpload' }, { docId: a.docId, ...(trusted.credential ? { credential: trusted.credential } : {}) });
      const id = randomUUID(); const key = randomBytes(32).toString('base64url'); const name = attachmentName(a.name); const type = validContentType(a.contentType);
      await sql.begin('read write', async tx => {
        // Serialize the bounded per-owner quota, including simultaneous start requests.
        await tx.unsafe('select pg_advisory_xact_lock(hashtext($1))', [ownerHash]);
        const count = await tx.unsafe(`select count(*)::int as count from ${schema}.file_uploads where owner_hash=$1 and storage_id is null and expires_at > now()`, [ownerHash]) as unknown as { count: number }[];
        if (count[0].count >= 8) throw new FileError('Too many unfinished uploads', 429);
        // Reserve the workspace quota now, so a session that cannot fit is refused before any bytes are sent.
        await reserveStorage(tx, schema, blobs, target.workspaceId, Number(a.size));
        await tx.unsafe(`insert into ${schema}.file_uploads(id,key_hash,owner_hash,doc_id,member_id,workspace_id,name,content_type,size,sha256,expires_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [id, digest(key), ownerHash, a.docId as string, target.memberId, target.workspaceId, name, type, a.size as number, hash, new Date(Date.now() + UPLOAD_TTL_MS)]);
      });
      return json({ uploadId: id, uploadKey: key, chunkBytes: ATTACHMENT_CHUNK_BYTES });
    }
    const chunk = /^\/api\/attachments\/([a-f0-9-]{36})\/chunk\/(0|[1-9]\d{0,3})$/.exec(path);
    const finish = /^\/api\/attachments\/([a-f0-9-]{36})\/finish$/.exec(path);
    if (!(chunk && req.method === 'PUT') && !(finish && req.method === 'POST')) return json({ error: 'Not found' }, 404);
    const key = req.headers.get('x-atlas-upload-key') ?? '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new FileError('Upload capability required', 403);
    const id = chunk?.[1] ?? finish![1]; const body = chunk ? await boundedBody(req, ATTACHMENT_CHUNK_BYTES) : await boundedBody(req, 1024);
    if (!chunk && body.length) throw new FileError('Finish request must be empty', 400);
    const result = await runStorageMutation(callerRoot(trusted), async (ctx, tx) => {
      const rows = await tx.unsafe(`select * from ${schema}.file_uploads where id=$1 for update`, [id]) as unknown as Upload[];
      const session = rows[0];
      if (!session || !constantEqual(session.key_hash, digest(key)) || !constantEqual(session.owner_hash, ownerHash) || session.expires_at.getTime() <= Date.now()) throw new FileError('Upload expired or unavailable', 403);
      const { doc, me } = await uploadTarget(ctx, session.doc_id as Id<'docs'>, trusted.credential);
      if (me._id !== session.member_id || doc.workspaceId !== session.workspace_id) throw new FileError('Upload owner changed', 403);
      if (chunk) {
        if (session.storage_id) throw new FileError('Upload is already complete', 409);
        const index = Number(chunk[2]); const expected = Math.min(ATTACHMENT_CHUNK_BYTES, session.size - index * ATTACHMENT_CHUNK_BYTES);
        if (expected <= 0 || body.length !== expected) throw new FileError('Chunk has the wrong size', 400);
        const hash = digest(body);
        if (index < session.next_index) {
          const stored = await tx.unsafe(`select sha256 from ${schema}.file_upload_chunks where upload_id=$1 and chunk_index=$2`, [id, index]) as unknown as { sha256: string }[];
          if (!stored[0] || !constantEqual(stored[0].sha256, hash)) throw new FileError('Chunk retry differs from the original', 409);
          return { uploadId: id, nextIndex: session.next_index, receivedBytes: session.received_bytes };
        }
        if (index !== session.next_index) throw new FileError('Upload chunks in order', 409);
        await tx.unsafe(`insert into ${schema}.file_upload_chunks(upload_id,chunk_index,content,sha256) values($1,$2,$3,$4)`, [id, index, body, hash]);
        await tx.unsafe(`update ${schema}.file_uploads set next_index=next_index+1, received_bytes=received_bytes+$2 where id=$1`, [id, body.length]);
        return { uploadId: id, nextIndex: index + 1, receivedBytes: session.received_bytes + body.length };
      }
      if (session.storage_id) return attachFile(ctx, me, { docId: doc._id, storageId: session.storage_id as Id<'_storage'>, name: session.name });
      if (session.received_bytes !== session.size) throw new FileError('Upload is incomplete', 409);
      // Verify the digest one chunk at a time before any bytes are written anywhere.
      const hash = createHash('sha256');
      for await (const part of chunksOf(tx, schema, id, session.next_index)) hash.update(part);
      const hashHex = hash.digest('hex'); if (!constantEqual(hashHex, session.sha256)) throw new FileError('Upload checksum does not match', 422);
      const storageId = await storeNew(tx, sql, schema, blobs, {
        workspaceId: session.workspace_id, owner: me._id, size: session.size, sha256: hashHex, contentType: session.content_type, uploadId: id,
      }, chunksOf(tx, schema, id, session.next_index));
      const attachment = await attachFile(ctx, me, { docId: doc._id, storageId: storageId as Id<'_storage'>, name: session.name });
      await tx.unsafe(`update ${schema}.file_uploads set storage_id=$2 where id=$1`, [id, storageId]);
      await tx.unsafe(`delete from ${schema}.file_upload_chunks where upload_id=$1`, [id]);
      return attachment;
    });
    return json(result);
  } catch (e) { return fileError(e); }
}

/* A stored file is someone's bytes, under whatever type they gave it, on the app's own origin. Only a
   picture, a sound or a video, which the UI shows or plays in place, is sent under its own type. Every
   other file, whatever its type (HTML, XML, JavaScript, CSS, JSON, PDF or anything unknown), is sent
   as plain bytes to save. So no page can load a stored file as a script or a style sheet, and a browser
   never shows one as a page. The type the uploader gave stays in the file's metadata, for the UI.
   An SVG is a picture the UI draws in an <img> only, where it runs nothing. It is sent under its own type
   so an <img> draws it, but as an attachment: opened from its link it downloads, and the sandbox policy and
   nosniff go with it as with every file. krnl-api's storage.rs sends the same. */
const PICTURES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const SENT_AS_THEMSELVES = new Set([
  ...PICTURES, 'image/avif', 'image/bmp', 'image/svg+xml',
  'video/mp4', 'video/webm', 'video/ogg', 'video/quicktime', 'video/x-m4v', 'video/3gpp', 'video/x-matroska',
  'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/ogg', 'audio/webm',
  'audio/flac', 'audio/x-flac', 'audio/aiff', 'audio/x-aiff',
]);
/** How a stored file is sent: under its own type (parameters dropped) or as bytes, and whether a browser shows it in place. */
export function servedAs(stored: unknown): { type: string; inline: boolean } {
  const bare = (/^[A-Za-z0-9!#$&^_.+/-]*/.exec(typeof stored === 'string' ? stored : '')?.[0] ?? '').toLowerCase();
  if (!SENT_AS_THEMSELVES.has(bare)) return { type: 'application/octet-stream', inline: false };
  return { type: bare, inline: PICTURES.includes(bare) };
}
/** The policy every stored file is served with: an opaque origin, and nothing it may load or run. */
export const STORED_FILE_CSP = "sandbox; default-src 'none'; frame-ancestors 'none'";
