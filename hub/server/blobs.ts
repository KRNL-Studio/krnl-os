// Where a file's bytes live. Metadata (size, digest, owner, workspace, claims) always stays in
// Postgres, on the `_storage` documents. The bytes go to R2 when it is configured, and to the
// `files` table otherwise (tests and local development). Each `_storage` document records the
// store and key its bytes were written under, so reads follow the file, not the current setting.
import type { Sql, TransactionSql } from 'postgres';
import { ConvexError } from 'convex/values';
import { S3Client, S3Error, type S3Config } from './s3';

export type StoreName = 'postgres' | 'r2';
export type Db = Sql<Record<string, never>>;
export type Tx = TransactionSql<Record<string, never>> | Db;
export type Source = Uint8Array | AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>;
export type BlobInfo = { size: number; sha256: string; contentType: string };

/** 5 GiB of stored bytes per workspace, counted from the metadata. */
export const WORKSPACE_QUOTA_BYTES = 5 * 1024 ** 3;
/** 50 GiB across every workspace together: what open sign-up may cost in storage. ATLAS_STORAGE_CEILING_BYTES overrides it. */
export const STORAGE_CEILING_BYTES = 50 * 1024 ** 3;
/** How old the total of stored bytes may be before it is read again. An upload never scans the files. */
export const STORED_TOTAL_TTL_MS = 30_000;

/** The ceiling in bytes from the environment: a whole number of bytes, or the default if it is missing or unreadable. */
export function ceilingFromEnv(value: string | undefined): number {
  const n = value?.trim() ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : STORAGE_CEILING_BYTES;
}
const READ_CHUNK_BYTES = 1024 * 1024;

export type BlobDriver = {
  readonly store: StoreName;
  key(fileId: string, workspaceId: string): string;
  /** Write a whole object. `sha256` is the hex digest of the bytes. Runs in `db` where it can. */
  put(db: Tx, key: string, source: Source, info: BlobInfo): Promise<void>;
  /** Copy within this store. Runs in `db` where it can. */
  copy(db: Tx, from: string, to: string, info: BlobInfo): Promise<void>;
  /** Stream an inclusive byte range. */
  open(key: string, size: number, range: { start: number; end: number }): Promise<ReadableStream<Uint8Array>>;
  head(key: string, db?: Tx): Promise<{ size: number; sha256: string | null } | null>;
  /** Remove bytes outside any transaction. The engine uses `noteBlob` so removal commits with its metadata. */
  remove(key: string): Promise<void>;
};

export type Blobs = {
  /** The store new bytes are written to. */
  readonly write: StoreName;
  readonly quotaBytes: number;
  /** Bytes every workspace together may store. */
  readonly ceilingBytes: number;
  driver(store: StoreName): BlobDriver;
  /** Refuse `bytes` more when every workspace together would then be over the ceiling. */
  reserveCeiling(db: Tx, schema: string, bytes: number): Promise<() => void>;
};

/** What the engine keeps about one stored file. Missing `store`/`key` mean the legacy Postgres layout. */
export type StoredFile = {
  path: string;
  store: StoreName;
  key: string;
  workspaceId: string | null;
  size: number;
  sha256: string;
  contentType: string | null;
};

export function storedFileOf(doc: Record<string, any>): StoredFile {
  const path = String(doc.path);
  return {
    path,
    store: doc.store === 'r2' ? 'r2' : 'postgres',
    key: typeof doc.key === 'string' ? doc.key : path,
    workspaceId: typeof doc.workspaceId === 'string' ? doc.workspaceId : null,
    size: Number(doc.size),
    sha256: String(doc.sha256 ?? ''),
    contentType: typeof doc.contentType === 'string' ? doc.contentType : null,
  };
}

const emptyStream = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() });
/** Metadata keeps the digest as base64 (as Convex did); the R2 signature needs hex. */
export const hexOfBase64 = (base64: string) => Buffer.from(base64, 'base64').toString('hex');
export const base64OfHex = (hex: string) => Buffer.from(hex, 'hex').toString('base64');

async function* parts(source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  if (!(source instanceof ReadableStream)) {
    yield* source;
    return;
  }
  const reader = source.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return;
      yield next.value;
    }
  } finally {
    reader.releaseLock();
  }
}
async function collect(source: Source): Promise<Buffer> {
  if (source instanceof Uint8Array) return Buffer.from(source);
  const chunks: Uint8Array[] = [];
  for await (const part of parts(source)) chunks.push(part);
  return Buffer.concat(chunks);
}
/** A web stream of the parts, for the R2 request body. */
const toStream = (source: Exclude<Source, Uint8Array>): ReadableStream<Uint8Array> => {
  if (source instanceof ReadableStream) return source;
  const it = parts(source);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await it.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel(reason) {
      await it.return(reason);
    },
  });
};

function postgresDriver(sql: Db, schema: string): BlobDriver {
  return {
    store: 'postgres',
    key: (fileId) => fileId,
    async put(db, key, source, info) {
      const bytes = await collect(source);
      await db.unsafe(`insert into ${schema}.files (id, content, content_type, size) values ($1, $2, $3, $4)`, [key, bytes, info.contentType, info.size]);
    },
    async copy(db, from, to) {
      const copied = await db.unsafe(`insert into ${schema}.files (id, content, content_type, size) select $2, content, content_type, size from ${schema}.files where id = $1 returning id`, [from, to]);
      if (!copied.length) throw new ConvexError({ code: 'not_found', message: 'That file is no longer stored' });
    },
    async open(key, size, range) {
      if (size === 0 || range.end < range.start) return emptyStream();
      let offset = range.start;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (offset > range.end) return controller.close();
          const length = Math.min(READ_CHUNK_BYTES, range.end - offset + 1);
          const rows = (await sql.unsafe(`select substring(content from $2 for $3) as content from ${schema}.files where id = $1`, [key, offset + 1, length])) as unknown as { content: Buffer }[];
          const part = rows[0]?.content;
          if (!part?.length) return controller.error(new ConvexError({ code: 'not_found', message: 'File removed during download' }));
          offset += part.length;
          controller.enqueue(new Uint8Array(part));
        },
      });
    },
    async head(key, db = sql) {
      const rows = (await db.unsafe(`select size from ${schema}.files where id = $1`, [key])) as unknown as { size: number }[];
      return rows[0] ? { size: Number(rows[0].size), sha256: null } : null;
    },
    async remove(key) {
      await sql.begin('read write', (tx) => tx.unsafe(`delete from ${schema}.files where id = $1`, [key]));
    },
  };
}

function r2Driver(client: S3Client): BlobDriver {
  const fail = (e: unknown): never => {
    if (e instanceof S3Error && e.status === 404) throw new ConvexError({ code: 'not_found', message: 'File missing from storage' });
    throw new ConvexError({ code: 'unavailable', message: 'File storage is unavailable. Try again.' });
  };
  return {
    store: 'r2',
    key: (fileId, workspaceId) => `${workspaceId}/${fileId}`,
    async put(_db, key, source, info) {
      const body = source instanceof Uint8Array ? source : toStream(source);
      await client.put(key, body, { size: info.size, sha256Hex: info.sha256, contentType: info.contentType }).catch(fail);
    },
    async copy(_db, from, to) {
      await client.copy(from, to).catch(fail);
    },
    async open(key, size, range) {
      if (size === 0 || range.end < range.start) return emptyStream();
      const res = await client.get(key, range).catch(fail);
      if (res.status !== 200 && res.status !== 206) {
        await res.body?.cancel();
        return fail(new S3Error(res.status, 'R2 GET failed'));
      }
      return res.body ?? emptyStream();
    },
    async head(key) {
      return await client.head(key).catch(fail);
    },
    async remove(key) {
      await client.remove(key).catch(fail);
    },
  };
}

export type R2Env = Record<string, string | undefined>;

/** R2 is configured by all four variables or by none. A partial setup fails closed rather than writing to Postgres. */
export function r2ConfigFromEnv(env: R2Env): S3Config | null {
  const endpoint = (env.R2_ENDPOINT ?? (env.R2_ACCOUNT_ID ? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : '')).replace(/\/+$/, '');
  const values = { R2_BUCKET: env.R2_BUCKET ?? '', 'R2_ACCOUNT_ID or R2_ENDPOINT': endpoint, R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID ?? '', R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY ?? '' };
  const missing = Object.entries(values).filter(([, v]) => !v).map(([name]) => name);
  if (missing.length === Object.keys(values).length) return null;
  if (missing.length) throw new Error(`R2 file storage is partly configured; also set ${missing.join(', ')}`);
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(values.R2_BUCKET)) throw new Error('R2_BUCKET is not a valid bucket name');
  return { endpoint, bucket: values.R2_BUCKET, accessKeyId: values.R2_ACCESS_KEY_ID, secretAccessKey: values.R2_SECRET_ACCESS_KEY };
}

export function createBlobs(sql: Db, schema: string, r2: S3Config | null, options: { quotaBytes?: number; ceilingBytes?: number; totalTtlMs?: number; fetch?: typeof fetch } = {}): Blobs {
  const pg = postgresDriver(sql, schema);
  const client = r2 ? new S3Client(r2, options.fetch) : null;
  const r2Store = client ? r2Driver(client) : null;
  const ceilingBytes = options.ceilingBytes ?? ceilingFromEnv(process.env.ATLAS_STORAGE_CEILING_BYTES);
  const ttl = options.totalTtlMs ?? STORED_TOTAL_TTL_MS;
  // The total of every stored file, read at most once per `ttl` by this process, which adds what it
  // accepts in between. Other instances' uploads and deletions show up at the next read, so the
  // ceiling can be passed by a few uploads' worth, never by a workspace's worth.
  let total: { bytes: number; readAt: number } | null = null;
  return {
    write: r2Store ? 'r2' : 'postgres',
    quotaBytes: options.quotaBytes ?? WORKSPACE_QUOTA_BYTES,
    ceilingBytes,
    driver(store) {
      if (store === 'postgres') return pg;
      if (!r2Store) throw new ConvexError({ code: 'unavailable', message: 'File storage on R2 is not configured' });
      return r2Store;
    },
    async reserveCeiling(db, schemaName, bytes) {
      if (!total || Date.now() - total.readAt >= ttl) {
        const previous = total;
        const [row] = (await db.unsafe(`select coalesce(sum((doc->>'size')::bigint), 0)::bigint as stored from ${schemaName}.documents where tbl = '_storage'`)) as unknown as { stored: string }[];
        if (total === previous) total = { bytes: Number(row.stored), readAt: Date.now() };
      }
      if (!total) throw new Error('Storage ceiling could not be read');
      if (total.bytes + bytes > ceilingBytes) throw new ConvexError({ code: 'storage_full', message: STORAGE_FULL });
      const reservation = total;
      reservation.bytes += bytes;
      return () => { reservation.bytes -= bytes; };
    },
  };
}

export function blobsFromEnv(env: R2Env, sql: Db, schema: string): Blobs {
  return createBlobs(sql, schema, r2ConfigFromEnv(env));
}

/** What a person sees when the ceiling is reached: it is nothing they did, and there is someone to ask. */
export const STORAGE_FULL = 'KRNL OS storage is full right now, so nothing new can be uploaded. Email team@krnl.studio and we will make room.';

const gb = (bytes: number) => `${Math.round((bytes / 1024 ** 3) * 100) / 100} GB`;

/**
 * Refuse a write that would take the workspace over its quota. Counts every stored file's
 * recorded size plus unfinished chunked uploads. Call inside a transaction: the advisory lock
 * is what serializes concurrent writers for one workspace.
 */
export async function reserveQuota(db: Tx, schema: string, workspaceId: string, bytes: number, quotaBytes: number, exceptUpload = ''): Promise<void> {
  await db.unsafe('select pg_advisory_xact_lock(hashtext($1))', [`atlas-files:${workspaceId}`]);
  const [row] = (await db.unsafe(
    `select
       coalesce((select sum((doc->>'size')::bigint) from ${schema}.documents where tbl = '_storage' and doc->>'workspaceId' = $1), 0)::bigint as stored,
       coalesce((select sum(size) from ${schema}.file_uploads where workspace_id = $1 and storage_id is null and expires_at > now() and id <> $2), 0)::bigint as pending`,
    [workspaceId, exceptUpload],
  )) as unknown as { stored: string; pending: string }[];
  if (Number(row.stored) + Number(row.pending) + bytes > quotaBytes) {
    throw new ConvexError({ code: 'quota_exceeded', message: `This workspace has used its ${gb(quotaBytes)} of file storage. Delete some files to upload more.` });
  }
}

/**
 * Refuse a write that would take its workspace over its quota, or every workspace over the ceiling.
 * A chunked upload (`exceptUpload`) reserved both when it started, so finishing it is only checked
 * against the quota, which skips its own reservation.
 */
export async function reserveStorage(db: Tx, schema: string, blobs: Blobs, workspaceId: string, bytes: number, exceptUpload = '') {
  await reserveQuota(db, schema, workspaceId, bytes, blobs.quotaBytes, exceptUpload);
  if (!exceptUpload) return blobs.reserveCeiling(db, schema, bytes);
}

/**
 * Record a bytes operation that a rollback could strand. `upload` is written before the bytes go
 * out (on its own connection, so it survives a rolled-back transaction); `delete` is written in the
 * transaction that removes the metadata, so it commits only with it. The sweep acts on both.
 */
export async function noteBlob(db: Tx, schema: string, action: 'upload' | 'delete', key: string, fileId: string, workspaceId: string | null): Promise<void> {
  await db.unsafe(
    `insert into ${schema}.file_blobs (object_key, file_id, action, workspace_id) values ($1, $2, $3, $4)
     on conflict (object_key) do update set action = excluded.action, created_at = now()`,
    [key, fileId, action, workspaceId],
  );
}

/** A separate private bucket for hosted backups, with no fallback and no signed browser URLs. */
export type BackupBlobs = {
  putIfAbsent(key: string, bytes: Uint8Array, sha256: string): Promise<boolean>;
  get(key: string): Promise<ReadableStream<Uint8Array> | null>;
  remove(key: string): Promise<void>;
};

export function backupBlobsFromEnv(env: R2Env): BackupBlobs | null {
  const config = r2ConfigFromEnv({
    R2_ENDPOINT: env.KRNL_BACKUP_R2_ENDPOINT,
    R2_ACCOUNT_ID: env.KRNL_BACKUP_R2_ACCOUNT_ID,
    R2_BUCKET: env.KRNL_BACKUP_R2_BUCKET,
    R2_ACCESS_KEY_ID: env.KRNL_BACKUP_R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: env.KRNL_BACKUP_R2_SECRET_ACCESS_KEY,
  });
  if (!config) return null;
  if (config.bucket === env.R2_BUCKET) throw new Error('The backup bucket must be dedicated to backup');
  const endpoint = new URL(config.endpoint);
  if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1')) {
    throw new Error('The backup bucket endpoint must use HTTPS');
  }
  const client = new S3Client(config);
  const timeoutMs = 5_000;
  return {
    async putIfAbsent(key, bytes, sha256) {
      try {
        await client.put(key, bytes, { size: bytes.length, sha256Hex: sha256, contentType: 'application/octet-stream', ifAbsent: true, timeoutMs });
        return true;
      } catch (error) {
        if (error instanceof S3Error && error.status === 412) return false;
        throw error;
      }
    },
    async get(key) {
      const res = await client.get(key, undefined, timeoutMs);
      if (res.status === 200 && res.body) return res.body;
      await res.body?.cancel();
      if (res.status === 404) return null;
      throw new S3Error(res.status, 'Backup bucket read failed');
    },
    remove: (key) => client.remove(key, timeoutMs),
  };
}
