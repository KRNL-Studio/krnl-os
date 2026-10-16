// Dry run by default. Gives every page longer than the search index covers its search tail
// (convex/lib/knowledge.ts searchTail), so words past the first 100,000 characters can be found.
// Pages saved after this change get theirs on save; this is for pages written before it.
//   ATLAS_DATABASE_URL=... npx tsx scripts/backfill-search-tails.ts [--apply] [--schema atlas]
import postgres from 'postgres';
import { pathToFileURL } from 'node:url';
import { INDEXED_CHARS, searchTail } from '../convex/lib/knowledge';

export async function backfillSearchTails(sql: postgres.Sql, { apply = false, schema = 'atlas' } = {}) {
  if (!/^[a-z][a-z0-9_]*$/.test(schema)) throw new Error('Invalid schema name');
  const table = `"${schema}".documents`;
  const changed: string[] = [];
  let after = '';
  for (;;) {
    const rows = await sql.unsafe<{ id: string; markdown: string; tail: string | null }[]>(
      `select id, doc->>'markdown' as markdown, doc->>'searchTail' as tail from ${table}
       where tbl = 'docs' and id > $1 and length(doc->>'markdown') > $2 order by id limit 20`,
      [after, INDEXED_CHARS],
    );
    if (!rows.length) return changed;
    for (const row of rows) {
      const tail = searchTail(row.markdown);
      if (tail === undefined || tail === row.tail) continue;
      changed.push(row.id);
      if (apply)
        await sql.unsafe(`update ${table} set doc = jsonb_set(doc, '{searchTail}', to_jsonb($2::text)) where id = $1`, [
          row.id,
          tail,
        ]);
    }
    after = rows[rows.length - 1].id;
  }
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
    const changed = await backfillSearchTails(sql, { apply, schema });
    console.log(`${apply ? 'Updated' : 'Would update'} ${changed.length} pages`);
  } finally {
    await sql.end();
  }
}
