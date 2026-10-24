// Moves the bytes of every file stored in Postgres (the `files` table) to R2, and then, as a
// separate and verified step, removes the Postgres copies.
//
// Copying is idempotent and resumable. A file marked `store: 'r2'` is skipped. An object already in
// R2 with the same size and digest is not written again. Each file is marked only after its R2
// object has been read back and verified, so a stopped run resumes where it left off.
//
// Purging is a separate step. It deletes a Postgres copy only when the R2 object is present with the
// same size and digest, which it reads back and recomputes first.
import { createHash } from 'node:crypto';
import { hexOfBase64, type Blobs, type Db } from './blobs';

export type MigrationOptions = {
  sql: Db;
  schema: string;
  blobs: Blobs;
  dryRun?: boolean;
  batch?: number;
  log?: (line: string) => void;
};

export type MigrationSummary = {
  copied: number;
  alreadyInR2: number;
  problems: number;
  purged: number;
  /** Dry runs only: what a real run would do. */
  wouldCopy: number;
  wouldPurge: number;
};

const digestOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** The workspace a file belongs to, from its claim (its metadata may predate the field). */
async function workspaceOf(sql: Db, schema: string, storageId: string, doc: Record<string, any>): Promise<string | null> {
  if (typeof doc.workspaceId === 'string') return doc.workspaceId;
  const rows = (await sql.unsafe(
    `select coalesce(
       (select m.doc->>'workspaceId' from ${schema}.documents m where m.tbl = 'docMedia' and m.doc->'storageId' = to_jsonb($1::text) limit 1),
       (select b.doc->>'workspaceId' from ${schema}.documents m join ${schema}.documents b on b.tbl = 'boards' and b.id = m.doc->>'boardId'
          where m.tbl = 'boardMedia' and m.doc->'storageId' = to_jsonb($1::text) limit 1)
     ) as workspace`,
    [storageId],
  )) as unknown as { workspace: string | null }[];
  return rows[0]?.workspace ?? null;
}

export async function migrateFilesToR2(o: MigrationOptions): Promise<MigrationSummary> {
  const { sql, schema } = o;
  const log = o.log ?? (() => {});
  const r2 = o.blobs.driver('r2');
  const batch = o.batch ?? 50;
  const summary: MigrationSummary = { copied: 0, alreadyInR2: 0, problems: 0, purged: 0, wouldCopy: 0, wouldPurge: 0 };
  let after = '';
  for (;;) {
    const rows = (await sql.unsafe(
      `select f.id, f.size, f.content_type, d.id as storage_id, d.doc
         from ${schema}.files f
         join ${schema}.documents d on d.tbl = '_storage' and d.doc->>'path' = f.id
        where f.id > $1 and coalesce(d.doc->>'store', 'postgres') = 'postgres'
        order by f.id limit $2`,
      [after, batch],
    )) as unknown as { id: string; size: number; content_type: string; storage_id: string; doc: Record<string, any> }[];
    if (!rows.length) break;
    for (const row of rows) {
      after = row.id;
      try {
        const bytes = ((await sql.unsafe(`select content from ${schema}.files where id = $1`, [row.id])) as unknown as { content: Buffer }[])[0]?.content;
        if (!bytes || bytes.length !== Number(row.size)) throw new Error('stored bytes do not match their recorded size');
        const digest = digestOf(bytes);
        if (row.doc.sha256 && hexOfBase64(String(row.doc.sha256)) !== digest) throw new Error('stored bytes do not match the recorded digest');
        const workspaceId = await workspaceOf(sql, schema, row.storage_id, row.doc);
        const key = r2.key(row.id, workspaceId ?? 'unattached');
        if (o.dryRun) {
          summary.wouldCopy++;
          log(`would copy ${row.storage_id} (${bytes.length} bytes) to ${key}`);
          continue;
        }
        const existing = await r2.head(key);
        if (existing && existing.size === bytes.length && existing.sha256 === digest) summary.alreadyInR2++;
        else {
          await r2.put(sql, key, bytes, { size: bytes.length, sha256: digest, contentType: row.content_type });
          summary.copied++;
        }
        const back = await r2.head(key);
        if (!back || back.size !== bytes.length || back.sha256 !== digest) throw new Error('the R2 object does not read back intact');
        // Marked only now, after verification. The condition keeps a concurrent upload's own marking intact.
        const patch = { store: 'r2', key, ...(workspaceId ? { workspaceId } : {}) };
        await sql.begin('read write', (tx) => tx.unsafe(
          `update ${schema}.documents set doc = doc || $2::text::jsonb where id = $1 and tbl = '_storage' and coalesce(doc->>'store', 'postgres') = 'postgres'`,
          [row.storage_id, JSON.stringify(patch)],
        ));
      } catch (e) {
        summary.problems++;
        log(`skipped ${row.storage_id}: ${(e as Error).message}`);
      }
    }
  }
  return summary;
}

/** Remove Postgres copies whose R2 object is present, the right size and holds the same digest. */
export async function purgePostgres(o: MigrationOptions): Promise<MigrationSummary> {
  const { sql, schema } = o;
  const log = o.log ?? (() => {});
  const r2 = o.blobs.driver('r2');
  const batch = o.batch ?? 50;
  const summary: MigrationSummary = { copied: 0, alreadyInR2: 0, problems: 0, purged: 0, wouldCopy: 0, wouldPurge: 0 };
  let after = '';
  for (;;) {
    const rows = (await sql.unsafe(
      `select f.id, f.size, d.id as storage_id, d.doc
         from ${schema}.files f
         join ${schema}.documents d on d.tbl = '_storage' and d.doc->>'path' = f.id
        where f.id > $1 and d.doc->>'store' = 'r2'
        order by f.id limit $2`,
      [after, batch],
    )) as unknown as { id: string; size: number; storage_id: string; doc: Record<string, any> }[];
    if (!rows.length) break;
    for (const row of rows) {
      after = row.id;
      try {
        const bytes = ((await sql.unsafe(`select content from ${schema}.files where id = $1`, [row.id])) as unknown as { content: Buffer }[])[0]?.content;
        if (!bytes || bytes.length !== Number(row.size)) throw new Error('stored bytes do not match their recorded size');
        const digest = digestOf(bytes);
        const back = await r2.head(String(row.doc.key));
        if (!back || back.size !== bytes.length || back.sha256 !== digest) throw new Error('the R2 copy is missing or differs; Postgres copy kept');
        if (o.dryRun) {
          summary.wouldPurge++;
          continue;
        }
        await sql.begin('read write', (tx) => tx.unsafe(`delete from ${schema}.files where id = $1`, [row.id]));
        summary.purged++;
      } catch (e) {
        summary.problems++;
        log(`not purged ${row.storage_id}: ${(e as Error).message}`);
      }
    }
  }
  return summary;
}
