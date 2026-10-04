// Import a Convex snapshot export into Atlas's Postgres, keeping every ID and creation
// time, so references between documents (and links people have) still work.
//
//   ATLAS_DATABASE_URL=... npx tsx scripts/import-convex.ts <unzipped export dir> [--schema atlas] [--skip-history]
//
// Every document is checked against convex/schema.ts first; nothing is written if any
// fails. Re-running is safe: documents already present are left as they are.
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { allTables, tableFor } from '../server/engine/registry';
import { stableId } from '../server/engine/ids';
import { validate } from '../server/engine/validate';

const [dir, ...flags] = process.argv.slice(2);
if (!dir) throw new Error('usage: import-convex.ts <export dir> [--schema atlas] [--skip-history]');
const schema = flags.includes('--schema') ? flags[flags.indexOf('--schema') + 1] : 'atlas';
const skipHistory = flags.includes('--skip-history');
const url = process.env.ATLAS_DATABASE_URL;
if (!url) throw new Error('Set ATLAS_DATABASE_URL');

const HISTORY = new Set(['historyMessages', 'historySessions', 'historyItems', 'historyNodes']);
type Doc = Record<string, unknown> & { _id: string; _creationTime: number };

const read = (path: string): Doc[] =>
  existsSync(path)
    ? readFileSync(path, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Doc)
    : [];

type Row = { id: string; tbl: string; creation_time: number; doc: string };
const rows: Row[] = [];
const problems: string[] = [];
const counts: Record<string, number> = {};

function add(tbl: string, d: Doc, id = d._id) {
  const { _id, _creationTime, ...fields } = d;
  void _id;
  const t = allTables().find((x) => x.key === tbl)!;
  try {
    if (t.documentType) validate(t.documentType, fields, tbl);
  } catch (e) {
    problems.push(`${tbl} ${d._id}: ${(e as Error).message}`);
  }
  rows.push({ id, tbl, creation_time: _creationTime, doc: JSON.stringify(fields) });
  counts[tbl] = (counts[tbl] ?? 0) + 1;
}

// The app's tables, by the name each has in the export.
for (const t of allTables().filter((x) => x.component === '' && !x.key.startsWith('_'))) {
  if (skipHistory && HISTORY.has(t.key)) continue;
  for (const d of read(join(dir, t.key, 'documents.jsonl'))) add(t.key, d);
}
// Components: the live documents (prosemirror-sync). Their export IDs belong to the
// component's own numbering, and nothing refers to them, so they get new ones.
for (const name of ['snapshots', 'deltas']) {
  const t = tableFor('prosemirrorSync', name);
  for (const d of read(join(dir, '_components', 'prosemirrorSync', name, 'documents.jsonl'))) add(t.key, d, stableId(t.number, `prosemirrorSync/${name}/${d._id}`));
}
// Files: _storage keeps Convex's IDs (see registry.ts); the bytes go to <schema>.files.
const files: { id: string; path: string; type: string; size: number; storage: Row }[] = [];
for (const d of read(join(dir, '_storage', 'documents.jsonl')) as (Doc & { contentType?: string; internalId?: string; size: number; sha256: string })[]) {
  const ext = (d.contentType ?? '').split('/')[1] ?? 'bin';
  const candidates = readdirSync(join(dir, '_storage')).filter((f) => f.startsWith(d._id));
  const path = candidates[0] ? join(dir, '_storage', candidates[0]) : join(dir, '_storage', `${d._id}.${ext}`);
  if (!existsSync(path)) {
    problems.push(`_storage ${d._id}: file missing in export`);
    continue;
  }
  const fileId = d.internalId ?? d._id;
  files.push({
    id: fileId,
    path,
    type: d.contentType ?? 'application/octet-stream',
    size: Number(d.size),
    storage: { id: d._id, tbl: '_storage', creation_time: d._creationTime, doc: JSON.stringify({ path: fileId, size: d.size, sha256: d.sha256, contentType: d.contentType ?? null }) },
  });
  counts._storage = (counts._storage ?? 0) + 1;
}

console.log('to import:', counts);
if (problems.length) {
  console.error(`${problems.length} documents do not match the schema:\n${problems.slice(0, 30).join('\n')}`);
  process.exit(1);
}

const sql = postgres(url, { prepare: false, max: 1, onnotice: () => {} });
let inserted = 0;
await sql.begin(async (tx) => {
  for (let i = 0; i < rows.length; i += 500) {
    const batch = rows.slice(i, i + 500);
    const r = await tx.unsafe(
      `insert into ${schema}.documents (id, tbl, creation_time, doc)
       select x.id, x.tbl, x.creation_time, x.doc::jsonb from jsonb_to_recordset($1::text::jsonb) as x(id text, tbl text, creation_time float8, doc text)
       on conflict (id) do nothing returning id`,
      [JSON.stringify(batch)],
    );
    inserted += r.length;
  }
  for (const f of files) {
    await tx.unsafe(`insert into ${schema}.files (id, content, content_type, size) values ($1, $2, $3, $4) on conflict (id) do nothing`, [f.id, readFileSync(f.path), f.type, f.size]);
    const r = await tx.unsafe(`insert into ${schema}.documents (id, tbl, creation_time, doc) values ($1, $2, $3, $4::text::jsonb) on conflict (id) do nothing returning id`, [f.storage.id, f.storage.tbl, f.storage.creation_time, f.storage.doc]);
    inserted += r.length;
  }
});
const total = await sql.unsafe(`select tbl, count(*)::int as n from ${schema}.documents group by tbl order by tbl`);
console.log(`inserted ${inserted} new documents; now in ${schema}:`, Object.fromEntries(total.map((r) => [r.tbl, r.n])));
await sql.end();
