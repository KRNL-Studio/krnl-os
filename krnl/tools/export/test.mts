/*
 * The export tool's test (KOB-190), on the verify instance's schema after seed.mjs: two workspaces and
 * nothing else. Run by test.sh:
 *
 *   cd hub && node --import tsx ../krnl/tools/export/test.mts --ids IDS.json --out DIR
 *
 * It exports both workspaces, then checks the files against the database without the tool's own code:
 * - every row of every table an export carries is in exactly one of the two (the database holds only them),
 * - each exported row equals the database's, apart from the fields the map removes,
 * - no removed field's value is anywhere in either file,
 * - each file's bytes are the stored ones (size and SHA-256 against the files table itself),
 * - the census names every table in the database,
 * - the header's schemaDigest is the one krnl-import's snapshot has (row_schema.json), so the app reads the file.
 * Then, on a copy of the schema broken on purpose, that a row the map's links miss (a database row whose
 * database is gone) is still exported and counted, and that a row of another workspace reached by a link stops the export and leaves no file.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync } from 'node:zlib';
import type { Sql } from 'postgres';
import { newId } from '../../../hub/server/engine/ids';
import { exportWorkspace } from './export.mts';

const postgres = createRequire(new URL('../../../hub/package.json', import.meta.url))('postgres') as typeof import('postgres');

const arg = (flag: string) => {
  const i = process.argv.indexOf(flag);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`${flag} is needed`);
  return process.argv[i + 1];
};
const ids = JSON.parse(readFileSync(arg('--ids'), 'utf8')) as { verify: string; other: string; schema: string };
const out = arg('--out');
const { digest: importerDigest, hostedDigest, numbers } = JSON.parse(readFileSync(new URL('../../crates/krnl-import/src/row_schema.json', import.meta.url), 'utf8'));
const url = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const sql = postgres(url, { max: 1, onnotice: () => {}, connection: { extra_float_digits: 3 } as never }) as unknown as Sql<Record<string, never>>;

type Line = Record<string, any>;
const failures: string[] = [];
const check = (ok: unknown, what: string) => {
  if (!ok) failures.push(what);
};
const read = (file: string): Line[] =>
  gunzipSync(readFileSync(file))
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

async function exportTo(schema: string, workspace: string, name: string, hostedMove = false) {
  const file = join(out, name);
  rmSync(file, { force: true });
  await exportWorkspace(sql, { workspace, out: file, schema, remote: false, hostedMove });
  return file;
}

async function hostedMoveGuards(schema: string) {
  const workspaceId = ids.verify;
  const documents = `${schema}.documents`;
  const insert = async (table: string, doc: Line) => {
    const id = newId(numbers[table]);
    await sql.unsafe(`insert into ${documents} (id, tbl, creation_time, doc) values ($1, $2, 1, $3)`, [id, table, { workspaceId, ...doc } as never]);
    return id;
  };
  const [key] = await sql.unsafe(`select id, doc from ${documents} where tbl = 'apiKeys' and doc->>'workspaceId' = $1`, [workspaceId]);
  const createdBy = key.doc.createdBy;
  const hosted = async (name: string) => read(await exportTo(schema, workspaceId, name, true));
  const withheld = (r: Line) => r.withheld === true && !('tokenHash' in r.doc) && !('hint' in r.doc);

  // A redeemed pairing pins a name even before the device has checked in.
  await insert('pairings', { keyId: key.id, device: 'desk', createdBy, label: 'Desk', perms: key.doc.perms, codeHash: 'c'.repeat(64), expiresAt: 1 });
  const agent = { kind: 'agent', role: 'member', agent: { runtime: 'local', createdBy, keyId: key.id } };
  await insert('members', { ...agent, name: 'codex@desk', removed: true });
  const paired = await hosted('paired.jsonl.gz');
  check(paired[0].schemaDigest === hostedDigest, 'the hosted export matches the importer');
  check(withheld(paired.find((r) => r.id === key.id)!), 'a pairing with no remaining agent keeps its key aside');
  check(!paired.some((r) => r.table === 'pairings'), 'no pairing code moves');
  await insert('members', { ...agent, name: 'claude@Desk' });
  const known = (await hosted('known.jsonl.gz')).find((r) => r.id === key.id)!;
  check(known.keyKind === 'device' && known.doc.tokenHash === key.doc.tokenHash, 'an agent pins the same device name');

  // The publisher owns both kinds of key. The form stays editable without a public link.
  const [database] = await sql.unsafe(`select id from ${documents} where tbl = 'databases' and doc->>'workspaceId' = $1`, [workspaceId]);
  const actorId = await insert('members', { kind: 'agent', role: 'member', name: 'Form: Contact' });
  const form = await insert('databaseForms', { databaseId: database.id, actorId, name: 'Contact', fields: [], defaults: {}, thankYou: 'Thanks',
    enabled: true, publishedBy: createdBy, tokenHash: 'b'.repeat(64) });
  const scoped = await insert('apiKeys', { ...key.doc, label: 'Reader', tokenHash: 'a'.repeat(64), scope: { projects: [], level: 'read', expiresAt: 1 } });
  await sql.unsafe(`update ${documents} set doc = jsonb_set(doc, '{deletion}', $1) where id = (select doc->>'userId' from ${documents} where id = $2)`,
    [{ at: 2, requestedAt: 1, job: newId(numbers._scheduled_functions) } as never, createdBy]);
  const pending = await hosted('pending.jsonl.gz');
  const reader = pending.find((r) => r.id === scoped)!;
  check(withheld(pending.find((r) => r.id === key.id)!) && reader.keyKind === 'workspace' && withheld(reader), 'pending deletion keeps both keys aside');
  const draft = pending.find((r) => r.id === form)!.doc;
  check(draft.enabled === false && !('tokenHash' in draft) && !('publishedBy' in draft), 'pending deletion keeps the form link off');
  check(!pending.some((r) => r.table === 'users' && 'deletion' in r.doc), 'no deletion record moves');
}

try {
  const schema = ids.schema;
  const files = [await exportTo(schema, ids.verify, 'verify.jsonl.gz'), await exportTo(schema, ids.other, 'other.jsonl.gz')];

  /* ---- the database, read here and not through the tool */
  const db = new Map<string, { tbl: string; ct: number; doc: Record<string, unknown> }>();
  for (const r of await sql.unsafe(`select id, tbl, creation_time, doc from ${schema}.documents`)) db.set(r.id, { tbl: r.tbl, ct: Number(r.creation_time), doc: r.doc });
  const stored = new Map<string, { digest: string; size: number }>();
  for (const r of await sql.unsafe(`select id, encode(sha256(content), 'base64') as digest, size from ${schema}.files`)) stored.set(r.id, { digest: r.digest, size: Number(r.size) });

  const exports = files.map((file) => {
    const lines = read(file);
    const [header, footer] = [lines[0], lines.at(-1)!];
    check(header.kind === 'header' && footer.kind === 'footer', `${file}: a header first and a footer last`);
    check(header.schemaDigest === importerDigest, `${file}: its schemaDigest ${header.schemaDigest} is not krnl-import's ${importerDigest}: rerun import-schema.mts`);
    const rows = lines.filter((l) => l.kind === 'row');
    const counted: Record<string, number> = {};
    for (const r of rows) counted[r.table] = (counted[r.table] ?? 0) + 1;
    for (const [table, n] of Object.entries(footer.rows as Record<string, number>)) check((counted[table] ?? 0) === n, `${file}: the footer counts ${n} ${table}, the file holds ${counted[table] ?? 0}`);
    const removed = new Map<string, string[]>(header.removed.map((x: Line) => [x.table, x.fields]));
    for (const r of rows) {
      const src = db.get(r.id);
      check(src?.tbl === r.table, `${file}: ${r.table} ${r.id} is not in the database`);
      if (!src) continue;
      check(src.ct === r.creationTime, `${file}: ${r.id} was made at ${src.ct}, the export says ${r.creationTime}`);
      let want: Record<string, unknown> = { ...src.doc };
      if (r.table === 'users') want = Object.fromEntries(Object.entries(want).filter(([k]) => header.people.fields.includes(k)));
      for (const f of removed.get(r.table) ?? []) delete want[f];
      check(isDeepStrictEqual(r.doc, want), `${file}: ${r.table} ${r.id} is not the database's row`);
    }
    // Files: the bytes, put back together, against their record and the files table.
    const bytes = new Map<string, Buffer[]>();
    const at = new Map<string, number>();
    for (const l of lines.filter((l) => l.kind === 'bytes')) {
      check((at.get(l.id) ?? 0) === l.at, `${file}: the bytes of ${l.id} are out of order`);
      const data = Buffer.from(l.data, 'base64');
      bytes.set(l.id, [...(bytes.get(l.id) ?? []), data]);
      at.set(l.id, (at.get(l.id) ?? 0) + data.length);
    }
    const fileLines = lines.filter((l) => l.kind === 'file');
    for (const f of fileLines) {
      const data = Buffer.concat(bytes.get(f.id) ?? []);
      const record = db.get(f.id)!.doc as { size: number; sha256: string; key?: string; path: string };
      const digest = createHash('sha256').update(data).digest('base64');
      check(data.length === f.size && f.size === record.size, `${file}: file ${f.id} is ${data.length} bytes, its record says ${record.size}`);
      check(digest === f.sha256 && f.sha256 === record.sha256, `${file}: file ${f.id} does not match its record's SHA-256`);
      check(isDeepStrictEqual(stored.get(record.key ?? record.path), { digest, size: data.length }), `${file}: file ${f.id} is not the bytes stored`);
    }
    const census = new Set(footer.census.map((c: Line) => c.table));
    check([...db.values()].every((r) => census.has(r.tbl)), `${file}: the census leaves out a table`);
    return { file, header, footer, rows, files: fileLines.length, text: gunzipSync(readFileSync(file)).toString('utf8') };
  });

  /* ---- every row in exactly one export */
  const carried = new Set<string>(exports.flatMap((e) => e.header.tables));
  const table: string[] = [];
  for (const t of [...carried].sort()) {
    const inDb = new Set([...db].filter(([, r]) => r.tbl === t).map(([id]) => id));
    const seen = exports.map((e) => new Set(e.rows.filter((r) => r.table === t).map((r) => r.id as string)));
    const union = new Set(seen.flatMap((s) => [...s]));
    if (t === 'users') check([...union].every((id) => inDb.has(id)), 'users: every person exported is a user');
    else {
      check(union.size === inDb.size && [...inDb].every((id) => union.has(id)), `${t}: the database has ${inDb.size}, the exports ${seen.map((s) => s.size).join(' + ')}`);
      check(seen.reduce((n, s) => n + s.size, 0) === union.size, `${t}: a row is in both exports`);
    }
    if (inDb.size) table.push(`${t.padEnd(26)} database ${String(inDb.size).padStart(3)}   exports ${seen.map((s) => s.size).join(' + ')}`);
  }

  /* ---- no removed value anywhere */
  const secrets = new Set<string>();
  for (const x of exports[0].header.removed as Line[])
    for (const r of db.values())
      if (r.tbl === x.table) for (const f of x.fields) if (typeof r.doc[f] === 'string' && (r.doc[f] as string).length >= 8) secrets.add(r.doc[f] as string);
  for (const e of exports) for (const s of secrets) check(!e.text.includes(s), `${e.file}: a removed value (${s.slice(0, 6)}...) is in it`);
  check(secrets.size > 0, 'the seed made no secret to look for');

  /* ---- the guards, on a copy of the schema broken on purpose */
  const broken = `${schema}_broken`;
  await sql.unsafe(`drop schema if exists ${broken} cascade`);
  await sql.unsafe(`create schema ${broken}`);
  try {
    for (const t of ['documents', 'files']) {
      await sql.unsafe(`create table ${broken}.${t} (like ${schema}.${t} including all)`);
      await sql.unsafe(`insert into ${broken}.${t} select * from ${schema}.${t}`);
    }
    await hostedMoveGuards(broken);
    // A database row of the workspace whose database is gone: no link reaches it, but it names the workspace.
    await sql.unsafe(`insert into ${broken}.documents (id, tbl, creation_time, doc) values ('zs7orphanrow00000000000000000000', 'databaseRows', 1, $1)`, [
      // An object: postgres.js encodes a jsonb parameter itself (a string would become a JSON string).
      { workspaceId: ids.verify, databaseId: 'zs7gone0000000000000000000000000', values: {}, order: 1 } as never,
    ]);
    const orphan = read(await exportTo(broken, ids.verify, 'broken-orphan.jsonl.gz'));
    check(isDeepStrictEqual(orphan.at(-1)!.notReached, { databaseRows: 1 }), `an orphan row is counted as not reached: ${JSON.stringify(orphan.at(-1)!.notReached)}`);
    check(orphan.some((l) => l.kind === 'row' && l.id === 'zs7orphanrow00000000000000000000'), 'an orphan row is still exported');

    // A page of the other workspace filed under one of this workspace's pages: a link reaches it.
    const [page] = await sql.unsafe(`select id from ${schema}.documents where tbl = 'docs' and doc->>'workspaceId' = $1 limit 1`, [ids.verify]);
    const [stray] = await sql.unsafe(`select doc from ${schema}.documents where tbl = 'docs' and doc->>'workspaceId' = $1 limit 1`, [ids.other]);
    await sql.unsafe(`insert into ${broken}.documents (id, tbl, creation_time, doc) values ('jn7strayfromother0000000000000000', 'docs', 2, $1)`, [{ ...stray.doc, parentId: page.id } as never]);
    const target = join(out, 'broken-stray.jsonl.gz');
    const refused = await exportTo(broken, ids.verify, 'broken-stray.jsonl.gz').then(
      () => null,
      (e: Error) => e.message,
    );
    check(refused?.includes(`belongs to ${ids.other}`), `a row of another workspace stops the export: ${refused}`);
    check(!existsSync(target) && !existsSync(`${target}.partial`), 'a stopped export leaves no file');
  } finally {
    await sql.unsafe(`drop schema if exists ${broken} cascade`);
  }

  console.log(table.join('\n'));
  for (const e of exports) console.log(`${e.file}: ${e.rows.length} rows, ${e.files} files, ${e.footer.bytes} bytes`);
  console.log(`removed values looked for: ${secrets.size}`);
  if (failures.length) {
    console.log(`FAILED:\n  ${failures.join('\n  ')}`);
    process.exitCode = 1;
  } else console.log(`the export test passed: ${exports.reduce((n, e) => n + e.rows.length, 0)} rows and ${exports.reduce((n, e) => n + e.files, 0)} files, against ${db.size} rows in the database`);
} finally {
  await sql.end();
}
