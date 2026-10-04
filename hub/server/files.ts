// File storage (Convex's ctx.storage) in Postgres: `atlas.files` holds the bytes,
// a `_storage` document the metadata. Files are small (board images), and keeping
// them in Atlas's own schema means its database login is the only credential it needs.
//
// Upload: a function calls ctx.storage.generateUploadUrl(); the browser POSTs the
// file there and gets { storageId } back, exactly as with Convex.
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Sql } from 'postgres';
import { recordUpload, type Storage } from './engine/runtime';

const MAX_BYTES = 4 * 1024 * 1024; // Vercel's request body limit is 4.5 MB
const TTL_MS = 60 * 60 * 1000;

export function publicOrigin(): string {
  if (process.env.ATLAS_PUBLIC_URL) return process.env.ATLAS_PUBLIC_URL.replace(/\/+$/, '');
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return 'http://localhost:5173';
}

const sign = (secret: string, payload: string) => createHmac('sha256', secret).update(`upload:${payload}`).digest('base64url');

export function fileStorage(sql: Sql<Record<string, never>>, schema: string, secret: string): Storage {
  return {
    async uploadUrl() {
      const exp = String(Date.now() + TTL_MS);
      return `${publicOrigin()}/api/storage/upload?exp=${exp}&sig=${sign(secret, exp)}`;
    },
    publicUrl(path: string) {
      return `${publicOrigin()}/api/storage/${encodeURIComponent(path)}`;
    },
    async remove(path: string) {
      await sql.unsafe(`delete from ${schema}.files where id = $1`, [path]);
    },
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export async function handleUpload(sql: Sql<Record<string, never>>, schema: string, secret: string, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const exp = url.searchParams.get('exp') ?? '';
  const sig = Buffer.from(url.searchParams.get('sig') ?? '');
  const want = Buffer.from(sign(secret, exp));
  if (sig.length !== want.length || !timingSafeEqual(sig, want) || Number(exp) < Date.now()) return json({ error: 'Upload link expired' }, 403);
  const body = Buffer.from(await req.arrayBuffer());
  if (body.length > MAX_BYTES) return json({ error: 'File too large (4 MB max)' }, 413);
  const id = randomUUID();
  const contentType = req.headers.get('content-type') || 'application/octet-stream';
  const sha256 = createHash('sha256').update(body).digest('base64');
  await sql.unsafe(`insert into ${schema}.files (id, content, content_type, size) values ($1, $2, $3, $4)`, [id, body, contentType, body.length]);
  const storageId = await recordUpload({ path: id, size: body.length, sha256, contentType });
  return json({ storageId });
}

export async function serveFile(sql: Sql<Record<string, never>>, schema: string, path: string): Promise<Response> {
  const rows = (await sql.unsafe(`select content, content_type from ${schema}.files where id = $1`, [path])) as unknown as { content: Buffer; content_type: string }[];
  if (!rows.length) return new Response('Not found', { status: 404 });
  return new Response(new Uint8Array(rows[0].content), {
    headers: { 'content-type': rows[0].content_type, 'cache-control': 'public, max-age=31536000, immutable' },
  });
}
