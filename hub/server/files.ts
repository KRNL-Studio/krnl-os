// Private file storage and resumable attachment transport on Atlas's own Postgres.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Sql } from 'postgres';
import type { Id } from '../convex/_generated/dataModel';
import { attachmentName, attachFile, uploadTarget } from '../convex/filesAccess';
import { newRoot, recordUpload, runQuery, runStorageMutation, type Storage, type StorageContext, type UploadGrant } from './engine/runtime';

const SMALL_MAX_BYTES = 4 * 1024 * 1024;
export const ATTACHMENT_CHUNK_BYTES = 1024 * 1024;
export const ATTACHMENT_MAX_BYTES = 100 * 1024 * 1024;
const UPLOAD_TTL_MS = 60 * 60_000;
export const DOWNLOAD_TTL_MS = 5 * 60_000;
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

export function fileStorage(sql: Sql<Record<string, never>>, schema: string, secret: string): Storage {
  return {
    async uploadUrl(grant?: UploadGrant) {
      const exp = String(Date.now() + UPLOAD_TTL_MS);
      if (!grant) return `${publicOrigin()}/api/storage/upload?exp=${exp}&sig=${sign(secret, 'upload', exp)}`;
      // Bound to its target and owner, and good for one upload (see handleUpload).
      const nonce = randomBytes(24).toString('base64url');
      const sig = sign(secret, 'upload', uploadPayload(exp, nonce, grant));
      const query = new URLSearchParams({ exp, nonce, target: grant.target, owner: grant.owner, sig });
      return `${publicOrigin()}/api/storage/upload?${query.toString()}`;
    },
    publicUrl(path, storageId, context) {
      // Hashes in this payload are never usable as an API credential. Only this signed,
      // scoped download endpoint carries them into an internal authorization query.
      const payload = Buffer.from(JSON.stringify({ v: 1, path, storageId: storageId ?? '', exp: linkExpiry(), ...minimalContext(context) })).toString('base64url');
      return `${publicOrigin()}/api/storage/${encodeURIComponent(path)}?storageId=${encodeURIComponent(storageId ?? '')}&token=${payload}.${sign(secret, 'download', payload)}`;
    },
    async remove(path) { await sql.unsafe(`delete from ${schema}.files where id = $1`, [path]); },
  };
}
export const filesStorage = fileStorage;

class FileError extends Error { constructor(message: string, readonly status: number) { super(message); } }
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

/** What an upload capability's signature covers. A grant covers its nonce, target and owner too. */
function uploadPayload(exp: string, nonce: string | null, grant: { target: string; owner: string } | null): string {
  return nonce === null ? exp : [exp, nonce, grant?.target ?? '', grant?.owner ?? ''].join('|');
}

export async function handleUpload(_sql: Sql<Record<string, never>>, schema: string, secret: string, req: Request): Promise<Response> {
  const url = new URL(req.url); const exp = url.searchParams.get('exp') ?? ''; const sig = url.searchParams.get('sig') ?? '';
  const nonce = url.searchParams.get('nonce');
  const grant = nonce === null ? null : { target: url.searchParams.get('target') ?? '', owner: url.searchParams.get('owner') ?? '' };
  const grantOk = grant === null || (/^[A-Za-z0-9_-]{20,64}$/.test(nonce!) && /^[A-Za-z0-9_-]{1,80}$/.test(grant.target) && /^[A-Za-z0-9_-]{1,80}$/.test(grant.owner));
  if (!/^\d+$/.test(exp) || !grantOk || !constantEqual(sig, sign(secret, 'upload', uploadPayload(exp, nonce, grant))) || Number(exp) <= Date.now() || Number(exp) > Date.now() + UPLOAD_TTL_MS) return json({ error: 'Upload link expired' }, 403);
  try {
    const body = await boundedBody(req, SMALL_MAX_BYTES);
    const id = randomUUID(); const contentType = validContentType(req.headers.get('content-type') ?? 'application/octet-stream');
    const sha256 = createHash('sha256').update(body).digest('base64');
    const storageId = await runStorageMutation(newRoot(null), async (_ctx, tx) => {
      // Single use: the nonce's marker row can be inserted once. A second upload with the same link finds it.
      if (grant) {
        const first = await tx.unsafe(`insert into ${schema}.files (id, content, content_type, size) values ($1, ''::bytea, 'grant', 0) on conflict (id) do nothing returning id`, [`grant:${nonce}`]);
        if (!first.length) throw new FileError('This upload link has already been used', 403);
      }
      await tx.unsafe(`insert into ${schema}.files (id, content, content_type, size) values ($1,$2,$3,$4)`, [id, body, contentType, body.length]);
      return recordUpload({ path: id, size: body.length, sha256, contentType, ...(grant ? { grant } : {}) });
    });
    return json({ storageId });
  } catch (e) { return fileError(e); }
}

export async function serveFile(sql: Sql<Record<string, never>>, schema: string, path: string, req?: Request, secret?: string): Promise<Response> {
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
    const rows = await sql.unsafe(`select f.size, f.content_type from ${schema}.files f join ${schema}.documents d on d.tbl = '_storage' and d.id = $2 and d.doc->>'path' = f.id where f.id = $1`, [path, signed.storageId]) as unknown as { size: number; content_type: string }[];
    if (!rows.length) return json({ error: 'Not found' }, 404);
    const file = rows[0]; let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (offset >= file.size) { controller.close(); return; }
        try {
          const chunks = await sql.unsafe(`select substring(content from $2 for $3) as content from ${schema}.files where id = $1`, [path, offset + 1, ATTACHMENT_CHUNK_BYTES]) as unknown as { content: Buffer }[];
          if (!chunks[0]?.content.length) throw new Error('File removed during download');
          offset += chunks[0].content.length; controller.enqueue(new Uint8Array(chunks[0].content));
        } catch (e) { controller.error(e); }
      },
    });
    const inline = /^image\/(png|jpeg|gif|webp)$/.test(file.content_type);
    const name = attachmentName(String(metadata.name)).replace(/["\\]/g, '_').replace(/[^\x20-\x7e]/g, '_');
    // A stored file never changes; this link may be reused (by this browser only) until it expires.
    const cacheFor = Math.max(0, Math.floor((signed.exp - Date.now()) / 1000));
    return new Response(body, { headers: { ...privateHeaders, 'cache-control': `private, max-age=${cacheFor}`, 'content-type': file.content_type, 'content-length': String(file.size), 'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${name}"; filename*=UTF-8''${encodeURIComponent(metadata.name)}` } });
  } catch (e) { return fileError(e); }
}

function fileError(e: unknown): Response {
  if (e instanceof FileError) return json({ error: e.message }, e.status);
  const data = (e as { data?: { code?: string; message?: string } })?.data;
  if (data?.code) return json({ error: data.message ?? 'Attachment request denied', code: data.code }, data.code === 'not_found' ? 404 : data.code === 'bad_request' ? 400 : 403);
  // Never log requests, bearer tokens or upload capabilities.
  return json({ error: 'Attachment request failed' }, 500);
}
function validContentType(value: string): string {
  if (value.length > 160 || Array.from(value).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) || !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:\s*;[^\r\n]*)?$/.test(value)) throw new FileError('Invalid content type', 400);
  return value.toLowerCase();
}

type Upload = { id: string; key_hash: string; owner_hash: string; doc_id: string; member_id: string; workspace_id: string; name: string; content_type: string; size: number; sha256: string; next_index: number; received_bytes: number; storage_id: string | null; expires_at: Date };
export type AttachmentDeps = {
  sql: Sql<Record<string, never>>; schema: string; secret: string;
  /** Verified WorkOS identity or device/run/OAuth credential. Never client-picked IDs. */
  authenticate: (req: Request) => Promise<StorageContext | null>;
};

export async function cleanupExpiredUploads(sql: Sql<Record<string, never>>, schema: string): Promise<void> {
  await sql.unsafe(`delete from ${schema}.file_uploads where id in (select id from ${schema}.file_uploads where expires_at <= now() order by expires_at limit 100)`);
}

export async function handleAttachment(req: Request, deps: AttachmentDeps): Promise<Response | null> {
  const path = new URL(req.url).pathname.replace(/\/+$/, '');
  if (!path.startsWith('/api/attachments/')) return null;
  try {
    const context = await deps.authenticate(req);
    if (!context || (!context.identity && !context.credential)) throw new FileError('Authentication required', 401);
    const trusted = minimalContext(context); const ownerHash = digest(JSON.stringify(trusted));
    const { sql, schema } = deps;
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
      await sql.begin(async tx => {
        // Serialize the bounded per-owner quota, including simultaneous start requests.
        await tx.unsafe('select pg_advisory_xact_lock(hashtext($1))', [ownerHash]);
        const count = await tx.unsafe(`select count(*)::int as count from ${schema}.file_uploads where owner_hash=$1 and storage_id is null and expires_at > now()`, [ownerHash]) as unknown as { count: number }[];
        if (count[0].count >= 8) throw new FileError('Too many unfinished uploads', 429);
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
      // Hash one chunk at a time: the whole-file buffer never enters Node memory.
      const hash = createHash('sha256');
      for (let i = 0; i < session.next_index; i++) {
        const chunks = await tx.unsafe(`select content from ${schema}.file_upload_chunks where upload_id=$1 and chunk_index=$2`, [id, i]) as unknown as { content: Buffer }[];
        if (!chunks[0]) throw new FileError('Upload is incomplete', 409);
        hash.update(chunks[0].content);
      }
      const hashHex = hash.digest('hex'); if (!constantEqual(hashHex, session.sha256)) throw new FileError('Upload checksum does not match', 422);
      const filePath = randomUUID();
      await tx.unsafe(`insert into ${schema}.files(id,content,content_type,size) select $2, coalesce(string_agg(content, ''::bytea order by chunk_index), ''::bytea), $3, $4 from ${schema}.file_upload_chunks where upload_id=$1`, [id, filePath, session.content_type, session.size]);
      const storageId = await recordUpload({ path: filePath, size: session.size, contentType: session.content_type, sha256: Buffer.from(hashHex, 'hex').toString('base64') });
      const attachment = await attachFile(ctx, me, { docId: doc._id, storageId: storageId as Id<'_storage'>, name: session.name });
      await tx.unsafe(`update ${schema}.file_uploads set storage_id=$2 where id=$1`, [id, storageId]);
      await tx.unsafe(`delete from ${schema}.file_upload_chunks where upload_id=$1`, [id]);
      return attachment;
    });
    return json(result);
  } catch (e) { return fileError(e); }
}
