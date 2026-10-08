// Dry run by default. Uses the database URL explicitly supplied by the operator;
// never reads env files, migrates a schema, or changes the document's live state.
import postgres from 'postgres';
import { pathToFileURL } from 'node:url';
import { blocksToMarkdown } from '../convex/lib/blocknote';
import { retainedRevisions, type RevisionMetadata } from '../convex/lib/revisions';

type Snapshot = RevisionMetadata & { docId: string; markdown?: string; blocks?: unknown };
type Stored = { id: string; doc: Snapshot; bytes: number };
export type CompactionReport = {
  documentId: string;
  beforeCount: number;
  afterCount: number;
  beforeBytes: number;
  afterBytes: number;
  removedRevisions: number[];
  shrunkRevisions: number[];
};

/** Only remove a legacy duplicate when its derived Markdown is exactly equal. */
export function compactSnapshot(snapshot: Snapshot): Snapshot {
  if (Array.isArray(snapshot.blocks) && snapshot.markdown === blocksToMarkdown(snapshot.blocks)) {
    const { markdown: _markdown, ...compact } = snapshot;
    return compact;
  }
  return snapshot;
}

export async function compactRevisions(
  sql: postgres.Sql,
  { apply = false, schema = 'atlas', docId }: { apply?: boolean; schema?: string; docId?: string } = {},
): Promise<CompactionReport[]> {
  if (!/^[a-z][a-z0-9_]*$/.test(schema)) throw new Error('Invalid schema name');
  const table = `"${schema}".documents`;
  const reports: CompactionReport[] = [];
  // Serializable isolation aborts an apply if a concurrent edit changes the
  // history being compacted. The whole run rolls back; rerun after writes stop.
  await sql.begin(apply ? 'isolation level serializable' : 'isolation level repeatable read read only', async (tx) => {
    let after = '';
    for (;;) {
      const docs = await tx.unsafe<{ doc_id: string }[]>(
        `select distinct doc->>'docId' as doc_id from ${table}
         where tbl = 'docRevisions' and doc->>'docId' > $1
         and ($2::text is null or doc->>'docId' = $2) order by doc_id limit 100`,
        [after, docId ?? null],
      );
      if (!docs.length) break;
      for (const { doc_id: id } of docs) {
        const rows = await tx.unsafe<Stored[]>(
          `select id, doc, octet_length(doc::text)::int as bytes from ${table}
           where tbl = 'docRevisions' and doc->>'docId' = $1
           order by (doc->>'revision')::bigint`,
          [id],
        );
        const keep = retainedRevisions(rows.map((row) => row.doc));
        const report: CompactionReport = {
          documentId: id,
          beforeCount: rows.length,
          afterCount: 0,
          beforeBytes: 0,
          afterBytes: 0,
          removedRevisions: [],
          shrunkRevisions: [],
        };
        for (const row of rows) {
          report.beforeBytes += row.bytes;
          if (!keep.has(row.doc.revision)) {
            report.removedRevisions.push(row.doc.revision);
            if (apply) await tx.unsafe(`delete from ${table} where id = $1 and tbl = 'docRevisions'`, [row.id]);
            continue;
          }
          const compact = compactSnapshot(row.doc);
          const [{ bytes }] = await tx.unsafe<{ bytes: number }[]>(
            'select octet_length($1::text::jsonb::text)::int as bytes',
            [JSON.stringify(compact)],
          );
          report.afterCount++;
          report.afterBytes += bytes;
          if (compact !== row.doc) {
            report.shrunkRevisions.push(row.doc.revision);
            if (apply)
              await tx.unsafe(`update ${table} set doc = $2::text::jsonb where id = $1 and tbl = 'docRevisions'`, [
                row.id,
                JSON.stringify(compact),
              ]);
          }
        }
        reports.push(report);
      }
      after = docs[docs.length - 1].doc_id;
    }
  });
  return reports;
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help')) {
    console.log(
      'ATLAS_TEST_DATABASE_URL=... npx tsx scripts/compact-revisions.ts [--apply] [--schema atlas] [--doc ID]',
    );
    console.log(
      'ATLAS_DATABASE_URL also supported. Dry run by default. Byte counts are logical JSONB text bytes, not disk usage.',
    );
    return;
  }
  let apply = false;
  let schema = 'atlas';
  let docId: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') apply = true;
    else if (['--schema', '--doc'].includes(argv[i]) && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      const flag = argv[i++];
      if (flag === '--schema') schema = argv[i];
      else docId = argv[i];
    } else throw new Error(`Unknown or incomplete argument: ${argv[i]}`);
  }
  const url = process.env.ATLAS_TEST_DATABASE_URL ?? process.env.ATLAS_DATABASE_URL;
  if (!url) throw new Error('Set ATLAS_TEST_DATABASE_URL or ATLAS_DATABASE_URL');
  const sql = postgres(url, { prepare: false, max: 1, onnotice: () => {} });
  try {
    const reports = await compactRevisions(sql, { apply, schema, docId });
    const totals = reports.reduce(
      (sum, row) => ({
        beforeCount: sum.beforeCount + row.beforeCount,
        afterCount: sum.afterCount + row.afterCount,
        beforeBytes: sum.beforeBytes + row.beforeBytes,
        afterBytes: sum.afterBytes + row.afterBytes,
      }),
      { beforeCount: 0, afterCount: 0, beforeBytes: 0, afterBytes: 0 },
    );
    console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', schema, reports, totals }, null, 2));
  } finally {
    await sql.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
