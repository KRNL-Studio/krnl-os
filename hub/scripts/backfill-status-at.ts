// Dry run by default. Gives each issue filed before KOB-129 the time it entered its status (`statusAt`): the time of
// the last "moved it from … to …" line on its activity. Issues that never moved count from when they were made, which
// needs nothing written. Issues that move after this change get theirs as they move.
//   ATLAS_DATABASE_URL=... npx tsx scripts/backfill-status-at.ts [--apply] [--schema atlas]
import postgres from 'postgres';
import { pathToFileURL } from 'node:url';

export async function backfillStatusAt(sql: postgres.Sql, { apply = false, schema = 'atlas' } = {}) {
  if (!/^[a-z][a-z0-9_]*$/.test(schema)) throw new Error('Invalid schema name');
  const table = `"${schema}".documents`;
  // Both updateIssue and GitHub's moves write this line, and nothing else starts with it.
  const moves = `select doc->>'issueId' as issue, max(creation_time) as at from ${table}
                 where tbl = 'issueActivity' and doc->>'body' like 'moved it from %' group by 1`;
  const rows = apply
    ? await sql.unsafe<{ id: string }[]>(
        `with moves as (${moves})
         update ${table} i set doc = jsonb_set(i.doc, '{statusAt}', to_jsonb(m.at))
         from moves m where i.tbl = 'issues' and i.id = m.issue and i.doc->'statusAt' is null
         returning i.id`,
      )
    : await sql.unsafe<{ id: string }[]>(
        `with moves as (${moves})
         select i.id from ${table} i join moves m on m.issue = i.id
         where i.tbl = 'issues' and i.doc->'statusAt' is null`,
      );
  return rows.map((r) => r.id).sort();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const at = argv.indexOf('--schema');
  const schema = at >= 0 ? argv[at + 1] : 'atlas';
  const url = process.env.ATLAS_DATABASE_URL;
  if (!url) throw new Error('Set ATLAS_DATABASE_URL');
  const sql = postgres(url, { prepare: false, max: 1, onnotice: () => {} });
  try {
    const changed = await backfillStatusAt(sql, { apply, schema });
    console.log(`${apply ? 'Updated' : 'Would update'} ${changed.length} issues`);
  } finally {
    await sql.end();
  }
}
