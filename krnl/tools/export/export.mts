/*
 * Exports one workspace from a KRNL OS Postgres database (the hosted backend, hub/server/engine) to a file
 * the desktop app imports (KOB-190, moving in). It only reads: everything comes from one read-only
 * REPEATABLE READ transaction, so every table is from the same moment and the database refuses any write.
 *
 *   cd hub && KRNL_EXPORT_DATABASE_URL=postgres://... \
 *     node --import tsx ../krnl/tools/export/export.mts --workspace ID --out FILE [--schema atlas] [--remote] [--inbox | --hosted-move]
 *
 * The URL comes from the environment, never the command line, so its password is not in the process list.
 * A database that is not on this machine needs --remote, so it is never read by accident.
 *
 * What goes in is what the hosted workspace export carries (the cascade map, hub/convex/lib/purge.ts), with
 * the same fields removed, but this moves a whole workspace rather than showing an admin what they can see:
 * - Rows are not read under anyone's access, and archived rows go too.
 * - Rows are found along every link in the map, not only the shortest. A row that names the workspace but
 *   that no link reached goes as well, and the footer counts it, because it means the map missed it.
 * - It also carries what the app needs to show the rows: each member's name, email and avatar (users), the
 *   editor's own copy of each page (prosemirrorSync), and the stored files with their bytes.
 *
 * The file is gzipped JSON Lines, one object per line, in this order:
 *   {kind: 'header', format, version, schemaDigest, workspace, tables, skipped, removed, ...}
 *   {kind: 'row', table, id, creationTime, doc}          doc in the engine's encoding, as stored
 *   {kind: 'file', id, size, sha256, contentType}        then its bytes:
 *   {kind: 'bytes', id, at, data}                        base64, in order, at most CHUNK bytes each
 *   {kind: 'footer', rows: {table: n}, files, bytes, notReached, missingFiles, census}
 * The census lists every table in the database with its rows there and here, and why any are left out.
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, renameSync, rmSync, createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { finished } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import type { Sql, TransactionSql } from 'postgres';
import { cascade, engineTables, type ExportRule, type Link } from '../../../hub/convex/lib/purge';
import { createBlobs, r2ConfigFromEnv, storedFileOf } from '../../../hub/server/blobs';
import { allTables } from '../../../hub/server/engine/registry';
import { carriedType, omissions, schemaDigest } from './schema-digest.mts';

const postgres = createRequire(new URL('../../../hub/package.json', import.meta.url))('postgres') as typeof import('postgres');

export const FORMAT = 'krnl-os-workspace';
export const VERSION = 1;
/** Bytes of a file per line. */
const CHUNK = 3 * 1024 * 1024;
/** Ids per query. */
const BATCH = 5000;

type Tx = TransactionSql<Record<string, never>>;
type Open = Extract<ExportRule, { never: readonly string[] }>;
type Found = { ct: number; keys: Record<string, unknown> };

/** The fields of a person that go with a workspace: enough to show who wrote what. The rest is their own. */
export const PEOPLE_FIELDS = ['name', 'email', 'avatarUrl'] as const;
/** The editor's copy of a page, in the prosemirror-sync component. Each row's `id` is the page's id. */
export const EDITOR_TABLES = ['prosemirrorSync/snapshots', 'prosemirrorSync/deltas'] as const;

const tableNames = Object.keys(cascade) as (keyof typeof cascade)[];
const rule = (t: string) => cascade[t as keyof typeof cascade]?.export;
/** The tables a workspace export carries, in the map's order, the workspace first. */
export const TABLES = ['workspaces', ...tableNames.filter((t) => t !== 'workspaces' && !('skip' in rule(t)) && (rule(t) as Open).in.includes('workspace'))];
const inPlan = new Set<string>(TABLES);

type Edge = { child: string; link: Link };
/** Every link into a table of the plan from the workspace or another table of the plan. */
const edges = new Map<string, Edge[]>();
for (const child of TABLES)
  for (const link of cascade[child as keyof typeof cascade].parents)
    if (inPlan.has(link.parent)) edges.set(link.parent, [...(edges.get(link.parent) ?? []), { child, link }]);

/** The fields of a table's rows that the links out of it read, plus the workspace, which every row is checked against. */
const keysOf = (table: string) => {
  const fields = new Set<string>(['workspaceId']);
  for (const { link } of edges.get(table) ?? []) {
    if ('held' in link) fields.add(link.held);
    else for (const from of Object.values(link.eq)) if (from !== '_id') fields.add(from);
  }
  for (const f of cascade[table as keyof typeof cascade]?.files ?? []) fields.add(f);
  if (table === 'members') fields.add('userId');
  return [...fields];
};

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
const keysSql = (table: string) => `jsonb_build_object(${keysOf(table).map((f) => `${quote(f)}, doc->${quote(f)}`).join(', ')})`;
const chunks = <T,>(xs: T[], n = BATCH) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const fail = (message: string): never => {
  throw new Error(message);
};

type Args = { workspace: string; out: string; schema: string; remote: boolean; hostedMove?: boolean };

function parseArgs(argv: string[]): Args & { inbox: boolean } {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const known = new Set(['--workspace', '--out', '--schema', '--remote', '--inbox', '--hosted-move']);
  let hostedMove = false;
  for (let i = 0; i < argv.length; i++) {
    if (!known.has(argv[i])) fail(`unknown argument ${argv[i]}`);
    if (argv[i] === '--hosted-move') hostedMove = true;
    else if (argv[i] !== '--remote' && argv[i] !== '--inbox') i++;
  }
  const workspace = value('--workspace') ?? fail('--workspace ID is needed');
  const out = value('--out') ?? fail('--out FILE is needed');
  const schema = value('--schema') ?? 'atlas';
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) fail(`${schema} is not a schema name`);
  if (!/^[a-z0-9]{10,64}$/.test(workspace)) fail(`${workspace} is not a workspace id`);
  if (hostedMove && argv.includes('--inbox')) fail('--hosted-move is for a workspace export only');
  return { workspace, out, schema, hostedMove, remote: argv.includes('--remote'), inbox: argv.includes('--inbox') };
}

/** A database on this machine, or one the operator named as remote on purpose. */
function checkHost(url: string, remote: boolean) {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return fail('KRNL_EXPORT_DATABASE_URL is not a URL');
  }
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !remote)
    fail(`the database is on ${host}, not this machine: pass --remote to read it (only ever read)`);
}

const log = (line: string) => process.stderr.write(`${line}\n`);

/** Writes lines to a gzipped file that only takes its name once it is complete. */
async function output(path: string) {
  if (existsSync(path)) fail(`${path} already exists`);
  const partial = `${path}.partial`;
  // Created new and private: it holds a workspace's content and its members' emails.
  const file = createWriteStream(partial, { fd: openSync(partial, 'wx', 0o600) });
  const gz = createGzip();
  gz.pipe(file);
  return {
    async write(value: unknown) {
      if (!gz.write(`${JSON.stringify(value)}\n`)) await once(gz, 'drain');
    },
    async done() {
      gz.end();
      await finished(file);
      const fd = openSync(partial, 'r');
      fsyncSync(fd);
      closeSync(fd);
      renameSync(partial, path);
    },
    abandon() {
      gz.destroy();
      file.destroy();
      rmSync(partial, { force: true });
    },
  };
}

/** Every row of the workspace: walked along the map's links, then any row that names the workspace and was missed. */
async function walk(tx: Tx, D: string, workspace: string) {
  const found = new Map<string, Map<string, Found>>(TABLES.map((t) => [t, new Map()]));
  const [root] = await tx.unsafe(`select id, creation_time, ${keysSql('workspaces')} as keys from ${D} where tbl = 'workspaces' and id = $1`, [workspace]);
  if (!root) fail(`there is no workspace ${workspace}`);
  found.get('workspaces')!.set(root.id, { ct: Number(root.creation_time), keys: root.keys });

  const queue: { table: string; ids: string[] }[] = [{ table: 'workspaces', ids: [root.id] }];
  const add = (table: string, rows: { id: string; creation_time: number; keys: Record<string, unknown> }[]) => {
    const have = found.get(table)!;
    const fresh = rows.filter((r) => !have.has(r.id));
    for (const r of fresh) have.set(r.id, { ct: Number(r.creation_time), keys: r.keys });
    if (fresh.length) queue.push({ table, ids: fresh.map((r) => r.id) });
    return fresh.length;
  };
  const follow = async (parent: string, ids: string[], { child, link }: Edge) => {
    const rows = found.get(parent)!;
    const sel = `select id, creation_time, ${keysSql(child)} as keys from ${D}`;
    if ('held' in link) {
      const held = [...new Set(ids.map((id) => rows.get(id)!.keys[link.held]).filter((v): v is string => typeof v === 'string'))];
      for (const part of chunks(held)) add(child, await tx.unsafe(`${sel} where tbl = $1 and id = any($2::text[])`, [child, part]) as never);
      return;
    }
    const eq = Object.entries(link.eq);
    const tuples = new Map<string, string[]>();
    for (const id of ids) {
      const values = eq.map(([, from]) => (from === '_id' ? id : rows.get(id)!.keys[from]));
      // A link's values are ids. One that is missing or not text would match differently here than in the app.
      if (!values.every((v): v is string => typeof v === 'string')) fail(`${parent} ${id} has no ${eq.map(([, f]) => f).join(', ')} to find its ${child} by`);
      tuples.set(JSON.stringify(values), values);
    }
    const on = eq.map(([field], i) => `d.doc->>${quote(field)} = p.v${i}`).join(' and ');
    const cols = eq.map((_, i) => `v${i}`).join(', ');
    const arrays = eq.map((_, i) => `$${i + 2}::text[]`).join(', ');
    for (const part of chunks([...tuples.values()])) {
      const columns = eq.map((_, i) => part.map((t) => t[i]));
      add(child, await tx.unsafe(`select d.id, d.creation_time, ${keysSql(child).replaceAll('doc->', 'd.doc->')} as keys from ${D} d join unnest(${arrays}) as p(${cols}) on ${on} where d.tbl = $1`, [child, ...columns]) as never);
    }
  };
  const drain = async () => {
    while (queue.length) {
      const { table, ids } = queue.shift()!;
      for (const edge of edges.get(table) ?? []) await follow(table, ids, edge);
    }
  };

  await drain();
  // Rows that name the workspace and that no link reached: the map missed them, but they are the workspace's.
  const notReached: Record<string, number> = {};
  for (const table of TABLES.slice(1)) {
    const named = await tx.unsafe(`select id, creation_time, ${keysSql(table)} as keys from ${D} where tbl = $1 and doc->>'workspaceId' = $2`, [table, workspace]);
    const added = add(table, named as never);
    if (added) notReached[table] = added;
  }
  await drain();

  // A row of another workspace means a link or a row is wrong. Nothing of another workspace leaves.
  for (const [table, rows] of found)
    for (const [id, { keys }] of rows)
      if (keys.workspaceId !== undefined && keys.workspaceId !== null && keys.workspaceId !== workspace)
        fail(`${table} ${id} was reached from this workspace but belongs to ${String(keys.workspaceId)}`);
  return { found, notReached };
}

const ordered = (rows: Map<string, Found>) => [...rows].sort(([a, x], [b, y]) => x.ct - y.ct || (a < b ? -1 : a > b ? 1 : 0)).map(([id]) => id);

/** Pairings stay behind. Only move a paired device if the core can infer the same restriction
 *  from its first ten remaining agents (agent_api/caller.rs, assert_may_name). */
async function keysNeedingPairing(tx: Tx, D: string, workspace: string) {
  const paired = await tx.unsafe(`select doc->>'keyId' as key, doc->>'device' as device from ${D}
    where tbl = 'pairings' and doc->>'workspaceId' = $1 and doc ? 'keyId' and doc ? 'device'`, [workspace]);
  const withheld = new Set<string>();
  if (!paired.length) return withheld;
  const names = new Map<string, string[]>();
  const agents = await tx.unsafe(`select doc->'agent'->>'keyId' as key, doc->>'name' as name from ${D}
    where tbl = 'members' and doc->>'workspaceId' = $1 and doc->'agent' ? 'keyId'
    and doc->>'removed' is distinct from 'true' order by creation_time, id collate "C"`, [workspace]);
  for (const { key, name } of agents) {
    const known = names.get(key) ?? [];
    if (known.length < 10) known.push(name);
    names.set(key, known);
  }
  const deviceAgent = /^(?:claude-code|claude|codex|cursor|gemini|opencode|agent|feed)@([a-z0-9_-]{1,60})$/i;
  for (const { key, device } of paired) {
    const inferred = names.get(key)?.find((n) => deviceAgent.test(n))?.split('@')[1];
    if (inferred?.toLowerCase() !== device.toLowerCase()) withheld.add(key);
  }
  return withheld;
}

/** Full rows by id, in the order given. */
async function* rowsById(tx: Tx, D: string, table: string, ids: string[]) {
  for (const part of chunks(ids, 500)) {
    const rows = (await tx.unsafe(`select id, creation_time, doc from ${D} where tbl = $1 and id = any($2::text[])`, [table, part])) as unknown as { id: string; creation_time: number; doc: Record<string, unknown> }[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of part) yield byId.get(id) ?? fail(`${table} ${id} went missing inside one snapshot`);
  }
}

/** The tables the header lists: the map's, the members' persons, the editor's copies and the stored files. */
const CARRIED = [...TABLES, 'users', ...EDITOR_TABLES, '_storage'];
/** The validators the rows were made under, each less the fields left out of it (schema-digest.mts). The desktop
 *  app compares it with its own (krnl-import's row_schema.json) before it reads a row. */
const digestFor = (hostedMove: boolean) => schemaDigest(
  Object.fromEntries(
    CARRIED.map((table) => {
      const { documentType } = allTables().find((t) => t.key === table) ?? fail(`${table} is not in the engine's registry`);
      const omitted =
        table === 'users'
          ? Object.keys(documentType.value).filter((f) => !(PEOPLE_FIELDS as readonly string[]).includes(f))
          : inPlan.has(table)
            ? (rule(table) as Open).never
            : [];
      return [table, carriedType(documentType, omissions(table, omitted, hostedMove))];
    }),
  ),
  hostedMove,
);

export const SCHEMA_DIGEST = digestFor(false);

export async function exportWorkspace(sql: Sql<Record<string, never>>, args: Args) {
  const D = `${args.schema}.documents`;
  const hostedMove = args.hostedMove === true;
  const removedFields = (table: string) => omissions(table, (rule(table) as Open).never, hostedMove);
  const out = await output(args.out);
  try {
    await sql.begin('isolation level repeatable read, read only', async (tx) => {
      await tx.unsafe('set local extra_float_digits = 3');
      const { found, notReached } = await walk(tx, D, args.workspace);
      const [workspace] = await tx.unsafe(`select doc->>'name' as name from ${D} where id = $1`, [args.workspace]);

      // People: the persons behind the workspace's members.
      const userIds = [...new Set([...found.get('members')!.values()].map((m) => m.keys.userId).filter((v): v is string => typeof v === 'string'))];
      const people = new Map<string, Found>();
      const deleting = new Set<string>();
      for (const part of chunks(userIds))
        for (const r of await tx.unsafe(`select id, creation_time, doc ? 'deletion' as deleting from ${D} where tbl = 'users' and id = any($1::text[])`, [part])) {
          people.set(r.id, { ct: Number(r.creation_time), keys: {} });
          if (hostedMove && r.deleting) deleting.add(r.id);
        }
      const pending = (member: unknown) => {
        const user = typeof member === 'string' && found.get('members')!.get(member)?.keys.userId;
        return typeof user === 'string' && deleting.has(user);
      };
      const needsPairing = hostedMove ? await keysNeedingPairing(tx, D, args.workspace) : new Set<string>();

      // The editor's copy of each page.
      const pageIds = [...found.get('docs')!.keys()];
      const editor = new Map<string, Map<string, Found>>(EDITOR_TABLES.map((t) => [t, new Map()]));
      for (const table of EDITOR_TABLES)
        for (const part of chunks(pageIds))
          for (const r of await tx.unsafe(`select id, creation_time from ${D} where tbl = $1 and doc->>'id' = any($2::text[])`, [table, part])) editor.get(table)!.set(r.id, { ct: Number(r.creation_time), keys: {} });

      // Stored files: the ones rows hold, and any other uploaded to the workspace.
      const held = new Set<string>();
      for (const table of TABLES)
        for (const field of cascade[table as keyof typeof cascade]?.files ?? [])
          for (const { keys } of found.get(table)!.values()) if (typeof keys[field] === 'string') held.add(keys[field] as string);
      const files = new Map<string, Found>();
      for (const part of chunks([...held]))
        for (const r of await tx.unsafe(`select id, creation_time from ${D} where tbl = '_storage' and id = any($1::text[])`, [part])) files.set(r.id, { ct: Number(r.creation_time), keys: {} });
      for (const r of await tx.unsafe(`select id, creation_time from ${D} where tbl = '_storage' and doc->>'workspaceId' = $1`, [args.workspace])) files.set(r.id, { ct: Number(r.creation_time), keys: {} });
      const missingFiles = [...held].filter((id) => !files.has(id)).sort();

      const skipped = tableNames.flatMap((table) => {
        const r = rule(table);
        if ('skip' in r) return [{ table, why: r.skip }];
        return r.in.includes('workspace') ? [] : [{ table, why: "in each person's own export, not a workspace's" }];
      });
      const removed = TABLES.flatMap((table) => {
        const never = removedFields(table);
        return never.length ? [{ table, fields: [...never] }] : [];
      });
      await out.write({
        kind: 'header',
        format: FORMAT,
        version: VERSION,
        ...(hostedMove && { hostedMove: true }),
        schemaDigest: hostedMove ? digestFor(true) : SCHEMA_DIGEST,
        exportedAt: new Date().toISOString(),
        schema: args.schema,
        workspace: { id: args.workspace, name: workspace?.name ?? null },
        tables: CARRIED,
        skipped,
        removed,
        people: { table: 'users', fields: [...PEOPLE_FIELDS] },
      });

      const counts: Record<string, number> = {};
      const emit = async (table: string, rows: Map<string, Found>, shape: (doc: Record<string, unknown>) => Record<string, unknown>) => {
        counts[table] = 0;
        for await (const r of rowsById(tx, D, table, ordered(rows))) {
          const doc = shape(r.doc);
          const row = { kind: 'row', table, id: r.id, creationTime: Number(r.creation_time), doc };
          if (hostedMove && table === 'apiKeys') {
            // keys.ts sets scope only on workspace keys. Labels and creators overlap.
            const keyKind = 'scope' in doc ? 'workspace' : 'device';
            const withheld = pending(doc.createdBy) || (keyKind === 'device' && !doc.invited && needsPairing.has(r.id));
            if (withheld) {
              delete doc.tokenHash;
              delete doc.hint;
            }
            await out.write({ ...row, keyKind, withheld });
          } else {
            if (hostedMove && table === 'databaseForms' && pending(doc.publishedBy)) {
              delete doc.tokenHash;
              delete doc.publishedBy;
              doc.enabled = false;
            }
            await out.write(row);
          }
          counts[table]++;
        }
        log(`${table}: ${counts[table]}`);
      };
      for (const table of TABLES) {
        const never = removedFields(table);
        await emit(table, found.get(table)!, (doc) => {
          const out = { ...doc };
          for (const f of never) delete out[f];
          // The purge can leave replies behind for a later batch. The completed export must
          // only refer to thread roots that it carries.
          if (table === 'messages' && typeof out.parentId === 'string' && !found.get(table)!.has(out.parentId))
            delete out.parentId;
          return out;
        });
      }
      await emit('users', people, (doc) => Object.fromEntries(PEOPLE_FIELDS.filter((f) => f in doc).map((f) => [f, doc[f]])));
      for (const table of EDITOR_TABLES) await emit(table, editor.get(table)!, (doc) => doc);

      // Each file's metadata row, then the file and its bytes, read through the engine's own drivers.
      let blobs: ReturnType<typeof createBlobs> | null = null;
      let bytes = 0;
      counts._storage = 0;
      for await (const r of rowsById(tx, D, '_storage', ordered(files))) {
        await out.write({ kind: 'row', table: '_storage', id: r.id, creationTime: Number(r.creation_time), doc: r.doc });
        counts._storage++;
        const meta = storedFileOf({ ...r.doc });
        await out.write({ kind: 'file', id: r.id, size: meta.size, sha256: meta.sha256, contentType: meta.contentType });
        if (meta.store === 'r2' && !r2ConfigFromEnv(process.env)) fail(`file ${r.id} is kept on R2: set the R2_* variables to read it`);
        blobs ??= createBlobs(tx as never, args.schema, meta.store === 'r2' ? r2ConfigFromEnv(process.env) : null);
        const stream = meta.size ? await blobs.driver(meta.store).open(meta.key, meta.size, { start: 0, end: meta.size - 1 }) : null;
        const hash = createHash('sha256');
        let at = 0;
        let pending: Buffer[] = [];
        let pendingBytes = 0;
        const flush = async () => {
          if (!pendingBytes) return;
          const data = Buffer.concat(pending);
          await out.write({ kind: 'bytes', id: r.id, at, data: data.toString('base64') });
          at += data.length;
          pending = [];
          pendingBytes = 0;
        };
        if (stream)
          for await (const part of stream as unknown as AsyncIterable<Uint8Array>) {
            hash.update(part);
            pending.push(Buffer.from(part));
            pendingBytes += part.length;
            if (pendingBytes >= CHUNK) await flush();
          }
        await flush();
        if (at !== meta.size) fail(`file ${r.id} has ${at} bytes, but its record says ${meta.size}`);
        if (meta.sha256 && hash.digest('base64') !== meta.sha256) fail(`file ${r.id} does not match its recorded SHA-256`);
        bytes += at;
      }
      log(`_storage: ${counts._storage} files, ${bytes} bytes`);

      // Every table in the database, with its rows there and here.
      const why = (table: string) => {
        if (inPlan.has(table) || EDITOR_TABLES.includes(table as never) || table === '_storage') return null;
        if (table === 'users') return `the members' persons, with ${PEOPLE_FIELDS.join(', ')} only`;
        const r = rule(table);
        if (r) return 'skip' in r ? r.skip : "in each person's own export, not a workspace's";
        return engineTables[table] ?? 'not in the cascade map';
      };
      const census = ((await tx.unsafe(`select tbl, count(*)::int as n from ${D} group by tbl order by tbl`)) as unknown as { tbl: string; n: number }[]).map((c) => ({
        table: c.tbl,
        inDatabase: c.n,
        exported: counts[c.tbl] ?? 0,
        ...(why(c.tbl) ? { why: why(c.tbl) } : {}),
      }));
      await out.write({ kind: 'footer', rows: counts, files: counts._storage, bytes, notReached, missingFiles, census });
      if (Object.keys(notReached).length) log(`rows the map's links did not reach, exported anyway: ${JSON.stringify(notReached)}`);
      if (missingFiles.length) log(`files rows hold that are not stored: ${missingFiles.length}`);
    });
    await out.done();
  } catch (e) {
    out.abandon();
    throw e;
  }
}

/** Private inbox history travels separately from the workspace archive. */
export async function exportInbox(sql: Sql<Record<string, never>>, args: Args) {
  const D = `${args.schema}.documents`;
  const archive = await sql.begin('isolation level repeatable read, read only', async (tx) => {
    await tx.unsafe('set local extra_float_digits = 3');
    const [workspace] = await tx.unsafe(`select id from ${D} where tbl = 'workspaces' and id = $1`, [args.workspace]);
    if (!workspace) fail('no such workspace');
    const notices = await tx.unsafe(
      `select id, creation_time as "creationTime", doc from ${D}
       where tbl = 'notifications' and doc->>'workspaceId' = $1 order by creation_time, id`,
      [args.workspace],
    );
    const ids = [...new Set(notices.flatMap(({ doc }) => [doc.recipientId, doc.actorId]).filter((id) => typeof id === 'string'))];
    const members = [];
    for (const part of chunks(ids)) {
      members.push(...await tx.unsafe(
        `select m.id, m.doc->>'kind' as kind, u.id as "userId", u.doc->>'email' as email
         from ${D} m left join ${D} u on u.tbl = 'users' and u.id = m.doc->>'userId'
         where m.tbl = 'members' and m.doc->>'workspaceId' = $1 and m.id = any($2::text[]) order by m.id`,
        [args.workspace, part],
      ));
    }
    return { format: 'krnl-os-inbox', version: 1, workspaceId: args.workspace, members, notices };
  });
  const out = await output(args.out);
  try {
    await out.write(archive);
    await out.done();
  } catch (error) {
    out.abandon();
    throw error;
  }
  log(`notifications: ${archive.notices.length}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const url = process.env.KRNL_EXPORT_DATABASE_URL ?? fail('set KRNL_EXPORT_DATABASE_URL to the database to read');
    checkHost(url, args.remote);
    const sql = postgres(url, {
      max: 1,
      onnotice: () => {},
      connection: { application_name: 'krnl-export', default_transaction_read_only: 'on' } as never,
    });
    try {
      await (args.inbox ? exportInbox : exportWorkspace)(sql, args);
    } finally {
      await sql.end();
    }
    log(`wrote ${args.out}`);
  } catch (e) {
    log(`export failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
