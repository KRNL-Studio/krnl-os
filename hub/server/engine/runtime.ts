// A Convex runtime on Postgres.
//
// Atlas's functions (convex/*.ts) and the components they use run unchanged:
// Convex's own client code builds every query into a plan and hands it to the
// global `Convex.syscall` / `Convex.asyncSyscall`, and this file answers those
// calls from Postgres, inside the transaction of the function being run.
//
// - A query runs in a read-only snapshot; a mutation in a serializable
//   transaction, retried on conflict, so the code keeps Convex's guarantees.
// - Actions and HTTP actions run outside any transaction; each runQuery or
//   runMutation they make is its own transaction, as in Convex.
// - Every read is noted by scope (a workspace, a user, a row other rows point at such
//   as a channel, or global) and table, and
//   every committed write is announced on the matching Realtime topics, so a
//   client re-runs a query only when something it read may have changed.
import { heldRun } from '../../shared/runHolds';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { actionGeneric, getFunctionAddress, httpActionGeneric, makeFunctionReference, mutationGeneric, queryGeneric } from 'convex/server';
import { compareValues, ConvexError, convexToJson, jsonToConvex, type JSONValue, type Value } from 'convex/values';
import { frozenError, keepsWriting, stillWriting, writableWhileFrozen, writeRefused, writesFrozen } from '../freeze';
import type { Sql, TransactionSql } from 'postgres';
import { newId, tableNumberOf } from './ids';
import { indexFields, tableByNumber, tableFor, type TableInfo } from './registry';
import { after, compare, indexedTextEquals, orderBy, Params, tsQuery, tsvExpr, upTo, type Order, type Row } from './sql';
import { validate } from './validate';
import { storedFileOf, type StoredFile, type StoreName } from '../blobs';
import { currentRequestId } from '../requestLog';
import { compileDatabaseView } from './databaseQuery';
import { compareKeys, groupLimit, rowKeys, type DatabaseRow, type Property, type ViewRequest, type ViewResult } from '../../shared/databases';
import type { Doc, Id, TableNames } from '../../convex/_generated/dataModel';

export type Identity = { tokenIdentifier: string; subject: string; issuer: string; [k: string]: unknown };
type Module = Record<string, any>;
type ModuleLoader = (path: string) => Promise<Module>;
export type Tx = TransactionSql<Record<string, never>> | Sql<Record<string, never>>;

/** Whose upload this is, which workspace and board it may be put on. Recorded with the file. */
export type UploadGrant = { target: string; owner: string; workspace: string };
type Rollback = () => void | Promise<void>;

/** The file operations that touch bytes. Implemented in server/files.ts over server/blobs.ts. */
export type Storage = {
  uploadUrl(grant: UploadGrant): Promise<string>;
  publicUrl(path: string, storageId?: string, context?: StorageContext): string;
  /** Inside the caller's transaction: the bytes go when the metadata row does. */
  remove(db: Tx, file: StoredFile): Promise<void>;
  /** Inside the caller's transaction: copy bytes into `workspaceId`, in input order. */
  copy(db: Tx, files: StoredFile[], workspaceId: string, onRollback?: (cleanup: Rollback) => void): Promise<{ path: string; store: StoreName; key: string }[]>;
};

/** The verified caller follows file links so access can be checked again at download time. */
export type StorageContext = {
  identity: Identity | null;
  credential?: { tokenHash: string; agent: string; mcp?: boolean; grant?: string };
};

export type EngineConfig = {
  sql: Sql<Record<string, never>>;
  /** Module loader per component path ('' is the app). */
  modules: Record<string, ModuleLoader>;
  topicSecret: string;
  /** The Postgres schema holding `documents` (tests use one per test). */
  schema?: string;
  storage?: Storage;
  /** Announce committed changes, after the mutation commits. Defaults to Realtime broadcast. */
  notify?: (tx: Tx, topic: string, tables: string[]) => Promise<void>;
};

let config: EngineConfig | null = null;
const engineScope = new AsyncLocalStorage<EngineConfig>();

export function configure(c: EngineConfig) {
  config = c;
  installGlobal();
}

/** Start a fixture request without inheriting an outer request's transaction. Nested calls and jobs
 *  inherit the fixture configuration. */
export function withEngineConfig<T>(c: EngineConfig, run: () => T): T {
  installGlobal();
  return engineScope.run(c, () => als.exit(run));
}

const cfg = () => {
  const active = engineScope.getStore() ?? config;
  if (!active) throw new Error('Engine not configured');
  return active;
};
/** The Postgres schema the engine is configured with. */
export const engineSchema = () => cfg().schema ?? 'atlas';
const D = () => `${engineSchema()}.documents`;

/** The text of a document as it is stored. Postgres cannot keep U+0000 in jsonb ("unsupported Unicode escape
 *  sequence"), though Convex strings may hold it, so it is dropped from every string here. It came from pasted
 *  terminal output or text pulled out of a file, where it means nothing. Every write to the documents table goes
 *  through this. */
export function storedJson(value: unknown): string {
  const json = JSON.stringify(value);
  // JSON writes U+0000 as \u0000, so text without that sequence is stored as it is, with no second pass.
  if (!json.includes('\\u0000')) return json;
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'string' && v.includes('\0') ? v.split('\0').join('') : v));
}

/* ---------------------------------------------------------------- contexts */

/** Shared by everything one request runs: the identity, what it read, what it wrote. */
export type Root = {
  identity: Identity | null;
  credential?: StorageContext['credential'];
  /** The caller's network address, as the transport determined it. */
  client?: { ip: string | null };
  scheduledFunctionId?: string;
  reads: Map<string, Set<string>>;
  writes: Map<string, Set<string>>;
  background: Promise<unknown>[];
  scopeCache: Map<string, string | null>;
  /** Each scope's topic home (homesOf), looked up once per request. */
  topicHomes: Map<string, TopicHome | null>;
  /** A write conflict seen inside a syscall. Convex's wrapper rethrows syscall errors as plain
   *  Errors, dropping Postgres's code, so write retries look here. */
  conflict: unknown;
  /** Opt-in diagnostics for local fixtures; never included in client notices. */
  profile?: (phase: string, ms: number) => void;
};

/* A transaction's lifetime, shared by everything running inside it. When a function fails,
   its other async branches may still be running; once the transaction (or a nested
   savepoint) has ended they must not touch the connection, which by then may belong to
   another request's transaction. Every database call checks its gate first. */
type Gate = { open: boolean; parent: Gate | null };
const alive = (g: Gate): boolean => g.open && (!g.parent || alive(g.parent));

type Exec = {
  gate: Gate;
  root: Root;
  kind: 'query' | 'mutation' | 'action' | 'http';
  component: string;
  tx: Tx | null;
  streams: Map<number, Stream>;
  nextStream: number;
  writes: Map<string, Set<string>>;
  jobs: string[];
  rollback?: Rollback[];
  paginated: number;
};

const als = new AsyncLocalStorage<Exec>();
const current = () => {
  const e = als.getStore();
  if (!e) throw new Error('Not inside a Convex function');
  return e;
};

export function newRoot(identity: Identity | null, client?: { ip: string | null }): Root {
  return { identity, ...(client ? { client } : {}), reads: new Map(), writes: new Map(), background: [], scopeCache: new Map(), topicHomes: new Map(), conflict: null };
}

/** Consecutive phase timings only when the request opts into diagnostics. */
export function databaseProfiler(prefix: string): (phase: string) => void {
  const profile = current().root.profile;
  if (!profile) return () => {};
  let prior = performance.now();
  return (phase: string) => {
    const now = performance.now();
    profile(`${prefix}.${phase}`, now - prior);
    prior = now;
  };
}

function exec(root: Root, kind: Exec['kind'], component: string, tx: Tx | null, gate: Gate = { open: true, parent: null }): Exec {
  return { gate, root, kind, component, tx, streams: new Map(), nextStream: 1, writes: new Map(), jobs: [], paginated: 0 };
}

/** The connection to use for this function: its transaction while that is still open. */
function dbOf(e: Exec): Tx {
  if (!e.tx) return cfg().sql;
  if (!alive(e.gate)) throw new Error('This function has already finished; its transaction is closed');
  return e.tx;
}

const addTo = (m: Map<string, Set<string>>, scope: string, table: string) => {
  let s = m.get(scope);
  if (!s) m.set(scope, (s = new Set()));
  s.add(table);
};

/* ---------------------------------------------------------------- scopes */

// Tables whose documents name no workspace themselves, and the field that leads to one.
const VIA: Record<string, [string, string]> = {
  issueActivity: ['issueId', 'issues'],
  boardOps: ['boardId', 'boards'],
  boardMedia: ['boardId', 'boards'],
  'prosemirrorSync/snapshots': ['id', 'docs'],
  'prosemirrorSync/deltas': ['id', 'docs'],
};
const silent = (t: TableInfo) => t.component === 'rateLimiter' || t.key.startsWith('_');

/** The fields of a board's row that move with every batch of edits. Everyone with the board open gets
 *  those edits as `boardOps`, so a notice on the row would only make every query that read the row
 *  (the whole board among them) run again in every tab (KOB-158). */
const BOARD_LIVE_FIELDS = new Set(['board', 'snapshotAt', 'theme', 'updatedAt', 'updatedBy']);
const MINUTE = 60_000;

/** A write to a board's row that needs no notice: only live fields changed, in the same minute as the
 *  last change. The row is always current; a boards list open elsewhere hears at most once a minute. */
function quietBoardWrite(before: Record<string, any> | null | undefined, after: Record<string, any> | null | undefined) {
  if (!before || !after) return false;
  if (Math.floor(before.updatedAt / MINUTE) !== Math.floor(after.updatedAt / MINUTE)) return false;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (key.startsWith('_') || BOARD_LIVE_FIELDS.has(key)) continue;
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) return false;
  }
  return true;
}

/** The scope of the document `id` names: its workspace, else its user. */
async function viaScope(e: Exec, id: unknown): Promise<string | null> {
  if (typeof id !== 'string') return null;
  if (e.root.scopeCache.has(id)) return e.root.scopeCache.get(id)!;
  const rows = (await dbOf(e).unsafe(`select doc->>'workspaceId' as w, doc->>'userId' as u from ${D()} where id = $1`, [id])) as unknown as { w: string | null; u: string | null }[];
  const scope = rows[0]?.w ? `ws:${rows[0].w}` : rows[0]?.u ? `u:${rows[0].u}` : null;
  e.root.scopeCache.set(id, scope);
  return scope;
}

/** Every scope a document belongs to: its workspace, its user, and so on. */
async function scopesOf(e: Exec, t: TableInfo, doc: Record<string, any>): Promise<string[]> {
  const out: string[] = [];
  if (t.key === 'workspaces') out.push(`ws:${doc._id}`);
  if (t.key === 'users') out.push(`u:${doc._id}`);
  if (typeof doc.workspaceId === 'string') out.push(`ws:${doc.workspaceId}`);
  if (typeof doc.userId === 'string') out.push(`u:${doc.userId}`);
  const via = VIA[t.key];
  if (via && !out.length) {
    const s = await viaScope(e, doc[via[0]]);
    if (s) out.push(s);
  }
  return out;
}

async function noteDocRead(e: Exec, t: TableInfo, doc: Record<string, any>) {
  if (silent(t)) return;
  if (t.key === 'databaseRows' || t.key === 'databases') return addTo(e.root.reads, `id:${doc._id}`, t.key);
  const scopes = await scopesOf(e, t, doc);
  addTo(e.root.reads, scopes[0] ?? 'global', t.key);
}

/** A document in a workspace that other rows point at (a channel, a thread's first message, an
 *  issue): reads pinned to it listen on `id:<it>`, so a post in one channel wakes only that
 *  channel's readers rather than everything open in the workspace. */
function pinnable(value: unknown): value is string {
  return typeof value === 'string' && !!tableByNumber(tableNumberOf(value))?.documentType?.value?.workspaceId;
}

/** A range read: scoped by the first ID it is pinned to (a workspace, a user, or anything in a
 *  workspace, such as a channel), else by the documents it found, else global. */
async function noteRangeRead(e: Exec, t: TableInfo, eqs: Map<string, Value | undefined>, docs: Record<string, any>[]) {
  if (silent(t)) return;
  for (const [field, value] of eqs) {
    if (typeof value !== 'string') continue;
    const of = tableByNumber(tableNumberOf(value));
    if (!of) continue;
    if (of.key === 'workspaces') return addTo(e.root.reads, `ws:${value}`, t.key);
    if (of.key === 'users') return addTo(e.root.reads, `u:${value}`, t.key);
    // Writes announce top-level fields only (noteWrite), so a nested one keeps the workspace.
    if (pinnable(value) && !field.includes('.')) return addTo(e.root.reads, `id:${value}`, t.key);
    if (of.documentType?.value?.workspaceId || of.documentType?.value?.userId) {
      const scope = await viaScope(e, value);
      if (scope) return addTo(e.root.reads, scope, t.key);
    }
  }
  if (!docs.length) return addTo(e.root.reads, 'global', t.key);
  for (const d of docs) await noteDocRead(e, t, d);
}

/** The topics a write wakes. The global topic, which everyone signed in may listen to, hears only
 *  of documents with no workspace or user of their own: a write in a workspace is announced to that
 *  workspace alone, so no one learns what changes in workspaces they are not in. (A read is noted
 *  as global only when it found nothing and named no workspace, user or document in one.) */
async function noteWrite(e: Exec, t: TableInfo, ...docs: (Record<string, any> | null)[]) {
  // Every write passes here inside its transaction. Frozen for the move, a mutation that may still write
  // (server/freeze.ts) writes only the tables no export carries; anything else rolls it back.
  if (writesFrozen() && !writableWhileFrozen(t.component, t.name)) throw frozenError();
  if (silent(t)) return;
  if (t.key === 'boards' && quietBoardWrite(docs[0], docs[1])) return;
  if (t.key === 'databases' && docs.length > 1 && ['properties', 'name', 'description', 'archived', 'projectId', 'folderId', 'storedComputed'].some((key) => JSON.stringify(docs[0]?.[key]) !== JSON.stringify(docs[1]?.[key]))) addTo(e.writes, `id:${docs[1]?._id}`, 'databaseSchema');
  const [before, after] = docs;
  const rankOnly = t.key === 'issues' && before && after && before.rank !== after.rank
    && [...Object.keys(before), ...Object.keys(after)].every((k) => k === 'rank' || k === '_creationTime' || JSON.stringify(before[k]) === JSON.stringify(after[k]));
  for (const d of docs) {
    if (!d) continue;
    if (t.key === 'databases') {
      addTo(e.writes, `id:${d._id}`, t.key);
      if (docs.length === 1 || ['properties', 'archived', 'projectId', 'folderId'].some((key) => JSON.stringify(docs[0]?.[key]) !== JSON.stringify(docs[1]?.[key])))
        addTo(e.writes, `ws:${d.workspaceId}`, 'databaseAccess');
    }
    // A workspace topic can outlive the listener's access to a database. Refresh through the ACL-checked query.
    if (t.key === 'databaseRows') { addTo(e.writes, `id:${d.databaseId}`, 'databaseRows'); addTo(e.writes, `id:${d._id}`, 'databaseRows'); }
    const scopes = await scopesOf(e, t, d);
    for (const s of scopes) addTo(e.writes, s, t.key);
    if (!scopes.length) addTo(e.writes, 'global', t.key);
    // Rank maintenance keeps the same column order. Wake the board without naming the moved rows' other references.
    if (rankOnly) {
      if (pinnable(d.projectId)) addTo(e.writes, `id:${d.projectId}`, t.key);
      continue;
    }
    // Every row a read could be pinned to through this document (see pinnable).
    for (const [k, v] of Object.entries(d)) if (k !== '_id' && pinnable(v)) addTo(e.writes, `id:${v}`, t.key);
  }
}

/** Active board metadata for command-menu search. The caller checks workspace and folder access. */
export async function* boardSearchRows(workspaceId: Id<'workspaces'>) {
  const e = current();
  if (e.component) throw new Error('Board search belongs to the app');
  await noteRangeRead(e, tableFor('', 'boards'), new Map([['workspaceId', workspaceId]]), []);
  type Row = Pick<Doc<'boards'>, '_id' | '_creationTime' | 'name' | 'projectId' | 'folderId'>;
  let last: Row | undefined;
  for (;;) {
    const p = new Params();
    const activeInWorkspace = [compare(p, 'workspaceId', '=', workspaceId), compare(p, 'archived', '=', false)].join(' and ');
    const after = last ? `and (creation_time, id collate "C") > (${p.add(last._creationTime)}::float8, ${p.add(last._id)}::text)` : '';
    const rows = await dbOf(e).unsafe(`select id as "_id", creation_time as "_creationTime", doc->>'name' as name, doc->>'projectId' as "projectId", doc->>'folderId' as "folderId" from ${D()} where tbl = 'boards' and ${activeInWorkspace} ${after} order by ${orderBy(['_creationTime', '_id'], 'asc')} limit 64`, p.values as never[]) as unknown as Row[];
    for (const row of rows) yield { ...row, projectId: row.projectId ?? undefined, folderId: row.folderId ?? undefined };
    if (rows.length < 64) return;
    last = rows[rows.length - 1];
  }
}

// A relation must recheck access after a move or schema change without subscribing to a hidden target.
export async function readDatabaseForAccess(workspaceId: Id<'workspaces'>, id: Id<'databases'>) {
  const e = current();
  addTo(e.root.reads, `ws:${workspaceId}`, 'databaseAccess');
  const row = await readRow(e, id);
  return row?.tbl === 'databases' ? toDoc(row) as Doc<'databases'> : null;
}

export async function readDatabaseRowForAccess(id: Id<'databaseRows'>) {
  const row = await readRow(current(), id);
  return row?.tbl === 'databaseRows' ? toDoc(row) as Doc<'databaseRows'> : null;
}

/** Called only after the database's Docs ACL has been checked by the app function. */
export async function databaseView(databaseId: string, properties: Property[], request: ViewRequest): Promise<ViewResult> {
  const e = current();
  if (e.component) throw new Error('Database views belong to the app');
  const mark = databaseProfiler('view');
  const query = compileDatabaseView(databaseId, properties, request, D());
  addTo(e.root.reads, `id:${databaseId}`, 'databaseRows');
  const result = (await dbOf(e).unsafe(query.text, query.values as never[]))[0] as unknown as Omit<ViewResult, 'rows'> & { rows: (ViewResult['rows'][number] & { __keys?: unknown[] })[] };
  mark('sql');
  const more = result.rows.length > query.limit;
  result.rows = result.rows.slice(0, query.limit);
  result.groupsTruncated = Number(result.groupsTotal) > groupLimit;
  result.groupsTotal = Number(result.groupsTotal);
  const keys = result.rows[result.rows.length - 1]?.__keys;
  result.cursor = more ? Buffer.from(JSON.stringify({ fingerprint: query.fingerprint, keys })).toString('base64url') : null;
  for (const row of result.rows) { if (request.nested) row.nestedKeys = row.__keys as never; delete row.__keys; }
  if (request.nested && result.rows.length) {
    const ids = [...new Set(result.rows.flatMap((r) => r.ancestors ?? []))];
    const selected = new Set(result.rows.map((r) => r._id));
    const context = ids.filter((id) => !selected.has(id));
    if (context.length) {
      const parents = await dbOf(e).unsafe(`select id as "_id", creation_time as "_creationTime", doc from ${D()} where tbl = 'databaseRows' and doc->>'databaseId' = $1 and doc->'archived' = 'false'::jsonb and id = any($2::text[])`, [databaseId, context]);
      result.rows.push(...parents.map((r) => ({ ...r.doc, _id: r._id, _creationTime: r._creationTime, contextOnly: true })) as ViewResult['rows']);
    }
    for (const row of result.rows.filter((r) => r.contextOnly)) {
      const source = result.rows.find((r) => !r.contextOnly && r.ancestors?.includes(row._id));
      if (source?.nestedKeys) row.nestedKeys = [...source.nestedKeys.slice(0, -2), (row.hierarchyOrder ?? [row.order]) as never, row._id];
    }
    // The cursor still belongs to the limited matching rows. Insert ancestor-only
    // context in that same root/path order before exposing the page to clients.
    if (context.length) result.rows.sort((a, b) => compareKeys(rowKeys(a, request), rowKeys(b, request), request));
    const parents = await dbOf(e).unsafe(`select distinct doc->>'parentId' as id from ${D()} where tbl = 'databaseRows' and doc->'databaseId' = to_jsonb($1::text) and doc->'archived' = 'false'::jsonb and doc->'parentId' = any(array(select to_jsonb(id) from unnest($2::text[]) id))`, [databaseId, result.rows.map((r) => r._id)]);
    const hasChildren = new Set(parents.map((r) => r.id));
    for (const row of result.rows) row.hasChildren = hasChildren.has(row._id);
  }
  mark('context');
  result.fingerprint = query.fingerprint;
  return result;
}

/** Scoped descendants, after the caller has checked the database's edit ACL. */
export async function databaseDescendants(databaseId: string, rowId: string) {
  const e = current();
  const rows = await dbOf(e).unsafe(`select id, creation_time, doc from ${D()} where tbl = 'databaseRows' and doc->>'databaseId' = $1 and doc->'ancestors' @> $2::text::jsonb limit 50001`, [databaseId, JSON.stringify([rowId])]);
  return rows.map((r) => ({ ...r.doc, _id: r.id, _creationTime: Number(r.creation_time) })) as ViewResult['rows'];
}

/** A topic's home: who may listen on it. `g` is everyone signed in, `u<id>` one user, `w<id>` the
 *  members of one workspace, and `p<id>` its presence room, the one kind members may also send on. Realtime's policy (supabase/atlas-provision.sql) reads it from the
 *  topic name and checks it against the listener's pass (realtimePass in server/realtime.ts). */
export type TopicHome = 'g' | `u${string}` | `w${string}` | `p${string}`;

/** A scope's topic: its home, then an HMAC of the scope, so that a topic in a workspace one may
 *  listen to still cannot be guessed. `id:` scopes live in the workspace of the document named. */
export function topicFor(scope: string, home: TopicHome): string {
  return `atlas-${home}-` + createHmac('sha256', cfg().topicSecret).update(scope).digest('base64url').slice(0, 22);
}

/** The home of every scope, looking up the workspace behind each `id:` scope in one query.
 *  A scope whose document names no workspace has no home: nothing may listen on it, so it is
 *  neither handed out nor announced. */
export async function homesOf(scopes: Iterable<string>, db: Sql | Tx = cfg().sql, cache?: Map<string, TopicHome | null>): Promise<Map<string, TopicHome | null>> {
  const out = new Map<string, TopicHome | null>();
  const pinned: string[] = [];
  for (const scope of scopes) {
    if (out.has(scope)) continue;
    if (cache?.has(scope)) out.set(scope, cache.get(scope)!);
    else if (scope === 'global') out.set(scope, 'g');
    else if (scope.startsWith('u:')) out.set(scope, `u${scope.slice(2)}`);
    else if (scope.startsWith('ws:')) out.set(scope, `w${scope.slice(3)}`);
    else if (scope.startsWith('id:')) pinned.push(scope.slice(3));
    else out.set(scope, null);
  }
  if (pinned.length) {
    const rows = (await db.unsafe(`select id, doc->>'workspaceId' as w from ${D()} where id = any($1::text[])`, [pinned])) as unknown as { id: string; w: string | null }[];
    const found = new Map(rows.map((r) => [r.id, r.w]));
    for (const id of pinned) {
      const w = found.get(id);
      out.set(`id:${id}`, w ? `w${w}` : null);
    }
  }
  for (const [scope, home] of out) cache?.set(scope, home);
  return out;
}

async function topicsOf(scoped: Map<string, Set<string>>, db?: Sql | Tx, cache?: Map<string, TopicHome | null>) {
  const homes = await homesOf(scoped.keys(), db, cache);
  const out: { topic: string; tables: string[]; home: TopicHome }[] = [];
  for (const scope of [...scoped.keys()].sort()) {
    const home = homes.get(scope);
    // Old write receipts may still carry the row-specific event key.
    if (home) out.push({ topic: topicFor(scope, home), tables: [...new Set([...scoped.get(scope)!].map((table) => table.startsWith('databaseRow:') ? 'databaseRows' : table))].sort(), home });
  }
  return out;
}

/** What a client should listen to, to know when this request's reads change. */
export async function depsOf(root: Root): Promise<{ topic: string; tables: string[] }[]> {
  return (await topicsOf(root.reads, undefined, root.topicHomes)).map(({ topic, tables }) => ({ topic, tables }));
}
/** Who may listen on which topics: the caller's user (none for an agent key) and the workspaces
 *  they are a current member of. */
export type TopicAccess = { userId: string | null; workspaces: Set<string> } | null;

export async function topicAccess(identity: Identity | null): Promise<TopicAccess> {
  if (!identity) return null;
  const sql = cfg().sql;
  const users = (await sql.unsafe(`select id from ${D()} where tbl = 'users' and doc->'tokenIdentifier' = to_jsonb($1::text) limit 1`, [identity.tokenIdentifier])) as unknown as { id: string }[];
  const userId = users[0]?.id;
  if (!userId) return null;
  const memberships = (await sql.unsafe(
    `select doc->>'workspaceId' as w from ${D()} where tbl = 'members' and doc->'userId' = to_jsonb($1::text) and coalesce((doc->>'removed')::boolean, false) = false`,
    [userId],
  )) as unknown as { w: string }[];
  return { userId, workspaces: new Set(memberships.map((m) => m.w)) };
}

/** Throws unless the engine's database answers a query (/api/health). */
export async function databaseReachable(): Promise<void> {
  await cfg().sql.unsafe('select 1');
}

/** The access of a live agent key (a device's key or a workspace API key): the workspace it belongs to. None for a key the
 *  agent API would refuse (keys.ts keyFor): revoked, expired, or of a workspace waiting to be deleted (kob-498). */
export async function agentTopicAccess(token: string): Promise<TopicAccess> {
  if (!token) return null;
  const hash = createHash('sha256').update(token).digest('hex');
  const rows = (await cfg().sql.unsafe(
    `select k.doc->>'workspaceId' as w from ${D()} k where k.tbl = 'apiKeys' and k.doc->'tokenHash' = to_jsonb($1::text) and coalesce((k.doc->>'revoked')::boolean, false) = false and coalesce((k.doc->'scope'->>'expiresAt')::float8 > $2::float8, true) and not exists (select 1 from ${D()} w where w.tbl = 'workspaces' and w.id = k.doc->>'workspaceId' and w.doc->'deletion'->>'at' is not null) limit 1`,
    [hash, Date.now()],
  )) as unknown as { w: string | null }[];
  return rows[0]?.w ? { userId: null, workspaces: new Set([rows[0].w]) } : null;
}

/** May someone with this access listen on a topic with this home? The same rule as the Realtime
 *  policy, so a topic is handed out only where the listener's pass will be accepted. */
export function mayListen(access: NonNullable<TopicAccess>, home: TopicHome): boolean {
  if (home === 'g') return true;
  if (home.startsWith('u')) return !!access.userId && home.slice(1) === access.userId;
  return access.workspaces.has(home.slice(1)); // w and p
}

/** depsOf, limited to topics the caller may listen on. Reads are noted before the app function
 *  checks access (a private document's read still names its workspace), so a topic is handed
 *  out only for the caller's own user, workspaces they are a current member of, and documents
 *  inside those workspaces. Callers with no access get none. Pass one access per request. */
export async function authorizedDepsOf(root: Root, access?: Promise<TopicAccess>): Promise<{ topic: string; tables: string[] }[]> {
  if (!root.reads.size) return [];
  const who = await (access ?? topicAccess(root.identity));
  if (!who) return [];
  return (await topicsOf(root.reads, undefined, root.topicHomes)).filter((d) => mayListen(who, d.home)).map(({ topic, tables }) => ({ topic, tables }));
}
/** What this request wrote, as topics: the writer's own client refreshes what it shows from these. */
export async function writesOf(root: Root): Promise<{ topic: string; tables: string[] }[]> {
  return (await topicsOf(root.writes, undefined, root.topicHomes)).map(({ topic, tables }) => ({ topic, tables }));
}

// atlas_private.announce_private wraps realtime.send: Atlas's role may not write realtime.messages
// itself (see supabase/atlas-provision.sql).
async function defaultNotify(tx: Tx, topic: string, tables: string[]) {
  // Private: only listeners whose pass covers the topic's home receive it.
  await tx.unsafe(`select atlas_private.announce_private($1::text::jsonb, $2)`, [JSON.stringify({ tables }), topic]);
}

/** Send the notices a mutation collected in its transaction, now that it has
 *  committed. A notice that fails is logged: the change itself has already been made.
 *  Sending one is a write (realtime.send inserts into realtime.messages), so it begins `read write` like every other
 *  write: on a pooled connection left read only, realtime.send only warns, and every notice was lost unseen. */
async function announce(notices: { topic: string; tables: string[] }[]) {
  if (!notices.length) return;
  const deliver = cfg().notify ?? defaultNotify;
  try {
    await transact(WRITE, async (out) => {
      for (const { topic, tables } of notices) await deliver(out, topic, tables);
    });
  } catch (err) {
    console.error('[engine] change notices failed after commit', err);
  }
}

/** Scoped batch lookup after the app checks access and validates keys. `withArchived` includes rows to restore. */
export async function databaseRowsFor(databaseId: string, properties: Property[], selector: { rowIds?: string[]; keyProperty?: string; keyValues?: unknown[]; withArchived?: boolean }) {
  const e = current();
  const values: any[] = [databaseId];
  const rowIds = selector.rowIds && selector.rowIds.length <= 500 ? selector.rowIds : undefined;
  let selection: string;
  if (rowIds) { values.push(rowIds); selection = 'id = any($2::text[])'; }
  else if (selector.keyProperty && properties.some((p) => p.id === selector.keyProperty) && selector.keyValues && selector.keyValues.length <= 500) {
    values.push(selector.keyProperty, JSON.stringify(selector.keyValues));
    selection = `(doc->'values'->$2::text) = any(select value from jsonb_array_elements($3::text::jsonb))`;
  } else throw new Error('Invalid row lookup');
  addTo(e.root.reads, `id:${databaseId}`, 'databaseRows');
  const rows = await dbOf(e).unsafe(`select id, creation_time, doc from ${D()} where tbl = 'databaseRows' and doc->>'databaseId' = $1 ${selector.withArchived ? '' : `and doc->'archived' = 'false'::jsonb`} and ${selection} ${rowIds ? 'order by creation_time, id collate "C"' : ''} limit 1001`, values);
  if (rows.length > 1000) throw new Error('Key matches too many rows');
  return rows.map((r) => ({ ...r.doc, _id: r.id, _creationTime: Number(r.creation_time) }));
}

/** How many rows hold each option id of one select, status or multi-select property. One aggregate, scoped to the database. */
export async function databaseOptionUsage(databaseId: string, propertyId: string, multiple: boolean): Promise<Record<string, number>> {
  const e = current();
  addTo(e.root.reads, `id:${databaseId}`, 'databaseRows');
  const rows = multiple
    ? await dbOf(e).unsafe(`select option.value as id, count(*)::int as n from ${D()} d cross join lateral jsonb_array_elements_text(case when jsonb_typeof(d.doc #> array['values', $2::text]) = 'array' then d.doc #> array['values', $2::text] else '[]'::jsonb end) option(value) where d.tbl = 'databaseRows' and d.doc->>'databaseId' = $1 group by option.value`, [databaseId, propertyId])
    : await dbOf(e).unsafe(`select d.doc #>> array['values', $2::text] as id, count(*)::int as n from ${D()} d where d.tbl = 'databaseRows' and d.doc->>'databaseId' = $1 and jsonb_typeof(d.doc #> array['values', $2::text]) = 'string' group by 1`, [databaseId, propertyId]);
  return Object.fromEntries(rows.map((r) => [r.id, Number(r.n)]));
}

/** Bounded engine batches, used after app ACL checks and schema/value validation. */
export async function insertDocuments(table: string, documents: Record<string, any>[]) {
  const e = current();
  const tx = needTx(e);
  const t = tableFor(e.component, table);
  // Not every batch passes noteWrite (databaseChanges below), so the freeze is checked here too.
  if (writesFrozen() && !writableWhileFrozen(t.component, t.name)) throw frozenError();
  if (documents.length > 50_000) throw new Error('Batch is too large');
  const mark = databaseProfiler(`insert.${table}`);
  const common: Record<string, any> = {};
  let validator = t.documentType;
  if (t.key === 'databaseChanges' && documents.length >= 500) {
    const first = systemFree(documents[0]);
    check(t, first);
    for (const [key, value] of Object.entries(first))
      if (value !== undefined && documents.every((document) => Object.is(document[key], value))) common[key] = value;
    validator = { ...t.documentType, value: Object.fromEntries(Object.entries(t.documentType.value).filter(([key]) => !(key in common))) };
  }
  const rows = documents.map((document) => {
    const fields = systemFree(document);
    for (const key of Object.keys(common)) delete fields[key];
    if (validator) validate(validator, fields, t.key);
    const supplied = typeof document._id === 'string';
    const id: string = supplied ? document._id : newId(t.number);
    if (supplied) tableOfId(e, id, table);
    const time = typeof document._creationTime === 'number' ? document._creationTime : creationTime();
    if (!Number.isFinite(time)) throw new Error('Invalid creation time');
    return { id, tbl: t.key, creation_time: time, doc: documentJson(t, fields) };
  });
  mark('encode');
  if (Object.keys(common).length) {
    // Parse shared batch metadata once. Every cell remains a full, independently
    // indexed history document in the same serializable transaction.
    await tx.unsafe(
      `insert into ${D()} select id, $2, creation_time, $3::text::jsonb || doc from jsonb_to_recordset($1::text::jsonb) as x(id text, creation_time double precision, doc jsonb)`,
      [storedJson(rows.map(({ id, creation_time, doc }) => ({ id, creation_time, doc }))), t.key, storedJson(documentJson(t, common))],
    );
  } else if (rows.length >= 500) {
    const escape = (value: string) => value.replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
    const chunks = function* () {
      for (let start = 0; start < rows.length; start += 2000)
        yield rows.slice(start, start + 2000).map((r) => `${escape(r.id)}\t${escape(r.tbl)}\t${r.creation_time}\t${escape(storedJson(r.doc))}\n`).join('');
    };
    // COPY keeps the same indexes, validation and serializable transaction while
    // avoiding an intermediate JSONB recordset for import rows and cell history.
    const copy = tx.unsafe(`copy ${D()} (id, tbl, creation_time, doc) from stdin`);
    // The client (postgres 3.4) completes this stream only when the COPY succeeds. An error Postgres reports after
    // the end of the data (a serialization failure, an id already taken) goes to the query, which has already
    // resolved with the stream, and was dropped: the insert never answered. Hear it from the query instead.
    const refused = new Promise<never>((_, reject) => {
      const query = copy as unknown as { reject: (error: Error) => void };
      const drop = query.reject;
      query.reject = (error) => {
        drop(error);
        reject(error);
      };
    });
    const stream = await copy.writable();
    await Promise.race([pipeline(Readable.from(chunks()), stream), refused]);
  } else if (rows.length) {
    await tx.unsafe(
      `insert into ${D()} select * from jsonb_to_recordset($1::text::jsonb) as x(id text, tbl text, creation_time double precision, doc jsonb)`,
      [storedJson(rows)],
    );
  }
  mark('write');
  if (t.key === 'databaseChanges' && documents.length) {
    const seen = new Set<string>();
    for (const document of documents) {
      addTo(e.writes, `ws:${document.workspaceId}`, t.key);
      for (const [key, value] of Object.entries(document))
        if (key !== '_id' && typeof value === 'string' && !seen.has(value)) {
          seen.add(value);
          if (pinnable(value)) addTo(e.writes, `id:${value}`, t.key);
        }
    }
  } else for (let i = 0; i < rows.length; i++) await noteWrite(e, t, { ...documents[i], _id: rows[i].id });
  mark('notices');
  return rows.map((r) => r.id);
}
export async function replaceDocuments(table: string, documents: Record<string, any>[]) {
  const e = current();
  const tx = needTx(e);
  const t = tableFor(e.component, table);
  if (!documents.length) return;
  if (documents.length > 500) throw new Error('Batch is too large');
  const rows = documents.map((document) => {
    tableOfId(e, document._id, table);
    const fields = systemFree(document);
    check(t, fields);
    return { id: document._id as string, doc: convexToJson(fields) };
  });
  await tx.unsafe(
    `update ${D()} d set doc = x.doc from jsonb_to_recordset($1::text::jsonb) as x(id text, doc jsonb) where d.id = x.id and d.tbl = $2`,
    [storedJson(rows), t.key],
  );
  for (const document of documents) await noteWrite(e, t, document);
}

/** Archive ordinary creations in one statement after the app's database ACL
 * check. Rows needing hierarchy, page or relation side effects use normal undo.
 * A later write protects the entire created row, as in the legacy undo path. */
export async function archiveCreatedRows(databaseId: string, batchId: string, undoId: string, memberId: string, properties: Property[]) {
  const e = current();
  const tx = needTx(e);
  const mark = databaseProfiler('undoCreated');
  const now = Date.now();
  const automatic = Object.fromEntries(properties.filter((p) => ['edited_time', 'edited_by'].includes(p.type)).map((p) => [p.id, p.type === 'edited_time' ? now : memberId]));
  // Scope estimates can be stale immediately after import. Fence the row
  // lookup and the per-row checks so the planner keeps the full index seeks.
  const rows = await tx.unsafe(
    `with eligible as materialized (
      select c.id as change_id, r.id as row_id
      from ${D()} c join lateral (select id, creation_time, doc from ${D()} where id = c.doc->>'rowId' and tbl = 'databaseRows' limit 1) r on true
      where c.tbl = 'databaseChanges'
        and ${indexedTextEquals('undoDatabaseId', 'c', '$1::text')}
        and ${indexedTextEquals('batchId', 'c', '$2::text')}
        and r.doc->'databaseId' = to_jsonb($1::text)
        and c.doc->>'kind' = 'created' and c.doc->>'propertyId' = '__created' and c.doc->'undoneBy' is null
        and coalesce(c.doc->'pending', 'false'::jsonb) = 'false'::jsonb and coalesce(c.doc->'derived', 'false'::jsonb) = 'false'::jsonb
        and r.doc->'archived' = 'false'::jsonb and r.doc->'pageId' is null and r.doc->'parentId' is null
        and not exists (select 1 from ${D()} child where child.tbl = 'databaseRows' and ${indexedTextEquals('databaseId', 'child', '$1::text')} and ${indexedTextEquals('parentId', 'child', 'r.id')} offset 0)
        and not exists (select 1 from ${D()} edge where edge.tbl = 'databaseRelationEdges' and ${indexedTextEquals('targetId', 'edge', 'r.id')} offset 0)
        and not exists (select 1 from ${D()} note where note.tbl = 'databaseComments' and ${indexedTextEquals('rowId', 'note', 'r.id')} offset 0)
        and not exists (select 1 from ${D()} later where later.tbl = 'databaseChanges' and ${indexedTextEquals('rowId', 'later', "c.doc->>'rowId'")} and later.creation_time > c.creation_time and later.doc->'batchId' <> to_jsonb($2::text) and later.doc->'batchId' <> to_jsonb($3::text) offset 0)
    ), marked as (
      update ${D()} c set doc = c.doc || jsonb_build_object('undoneBy', $3::text) from eligible e where c.id = e.change_id returning c.id
    )
    update ${D()} r set doc = r.doc || jsonb_build_object('archived', true, 'editedAt', $4::double precision, 'editedBy', $5::text, 'values', (r.doc->'values') || $6::text::jsonb)
    from eligible e where r.id = e.row_id returning r.id, r.creation_time, r.doc`,
    [databaseId, batchId, undoId, now, memberId, JSON.stringify(automatic)],
  );
  mark('archive');
  const rowTable = tableFor('', 'databaseRows');
  for (const row of rows) await noteWrite(e, rowTable, { ...row.doc, _id: row.id });
  await insertDocuments('databaseChanges', rows.map((row) => ({
    workspaceId: row.doc.workspaceId, databaseId, rowId: row.id, propertyId: '__archived',
    before: false, after: true, by: memberId, at: now, batchId: undoId, undoDatabaseId: databaseId,
  })));
  addTo(e.root.reads, `id:${databaseId}`, 'databaseChanges');
  mark('history');
  const remaining = rows.length ? await tx.unsafe(
    `select 1 from ${D()} where tbl = 'databaseChanges' and coalesce(doc->'undoDatabaseId', doc->'databaseId') = to_jsonb($1::text) and doc->'batchId' = to_jsonb($2::text) and doc->'undoneBy' is null and coalesce(doc->'pending', 'false'::jsonb) = 'false'::jsonb and coalesce(doc->'derived', 'false'::jsonb) = 'false'::jsonb limit 1`,
    [databaseId, batchId],
  ) : [true];
  mark('remaining');
  return { restored: rows.length, complete: !remaining.length };
}
export async function finishPropertyConversion(
  databaseId: string,
  batchId: string,
  propertyId: string,
  memberId: string,
  properties: Property[],
) {
  const e = current();
  const tx = needTx(e);
  const now = Date.now();
  const automatic = Object.fromEntries(
    properties
      .filter((p) => ['edited_time', 'edited_by'].includes(p.type))
      .map((p) => [p.id, p.type === 'edited_time' ? now : memberId]),
  );
  const rows = await tx.unsafe(
    `update ${D()} set doc = jsonb_set(jsonb_set(jsonb_set(jsonb_set(doc - 'pendingConversion', '{values}', (doc->'values') || jsonb_build_object($3::text, doc->'pendingConversion'->'value') || $6::text::jsonb, true), '{searchText}', doc->'pendingConversion'->'searchText'), '{editedBy}', to_jsonb($4::text)), '{editedAt}', to_jsonb($5::double precision)) where tbl = 'databaseRows' and doc->>'databaseId' = $1 and doc->'pendingConversion'->>'batchId' = $2 returning id, creation_time, doc`,
    [databaseId, batchId, propertyId, memberId, now, JSON.stringify(automatic)],
  );
  for (const row of rows) await noteWrite(e, tableFor('', 'databaseRows'), { ...row.doc, _id: row.id });
  await tx.unsafe(
    `update ${D()} set doc = doc - 'pending' where tbl = 'databaseChanges' and doc->>'databaseId' = $1 and doc->>'batchId' = $2`,
    [databaseId, batchId],
  );
  addTo(e.writes, `id:${databaseId}`, 'databaseChanges');
}

/* ---------------------------------------------------------------- documents */

const toDoc = (r: Row): Record<string, any> => ({ ...(jsonToConvex(r.doc as never) as Record<string, Value>), _id: r.id, _creationTime: Number(r.creation_time) });

function systemFree(value: Record<string, any>) {
  const { _id, _creationTime, ...rest } = value;
  void _id;
  void _creationTime;
  return rest;
}

function check(t: TableInfo, fields: Record<string, any>) {
  if (t.documentType) validate(t.documentType, fields, t.key);
}

// Registered object fields have already been validated. JSONB orders their keys,
// so sorting and cloning every flat history record adds no storage semantics.
// Nested and special Convex values still go through the SDK's exact encoding.
function documentJson(t: TableInfo, fields: Record<string, any>) {
  if (t.documentType?.type !== 'object') return convexToJson(fields);
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    out[key] = value === null || ['string', 'boolean'].includes(typeof value) ||
      (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0))
      ? value : convexToJson(value);
  }
  return out;
}

let lastCreation = 0;
const creationTime = () => (lastCreation = Math.max(Date.now(), lastCreation + 0.001));

async function readRow(e: Exec, id: string): Promise<Row | null> {
  const rows = (await dbOf(e).unsafe(`select id, tbl, creation_time, doc from ${D()} where id = $1`, [id])) as unknown as Row[];
  return rows[0] ?? null;
}

function tableOfId(e: Exec, id: string, table?: string | null): TableInfo {
  const t = tableByNumber(tableNumberOf(id));
  if (!t) throw new Error(`Invalid argument \`id\`: "${id}" is not an ID`);
  if (table && t.key !== tableFor(e.component, table).key) {
    throw new Error(`Invalid argument \`id\`: expected an ID in table "${table}", got one in "${t.name}"`);
  }
  return t;
}

const needTx = (e: Exec) => {
  if (!e.tx || e.kind === 'query') throw new Error('Writes are only allowed in mutations');
  return dbOf(e);
};

/* ---------------------------------------------------------------- queries */

type RangeExpr = { type: 'Eq' | 'Gt' | 'Gte' | 'Lt' | 'Lte'; fieldPath: string; value: any };
type Plan = {
  source:
    | { type: 'FullTableScan'; tableName: string; order: Order | null }
    | { type: 'IndexRange'; indexName: string; range: RangeExpr[]; order: Order | null }
    | { type: 'Search'; indexName: string; filters: { type: 'Search' | 'Eq'; fieldPath: string; value: any }[] };
  operators: ({ filter: any } | { limit: number })[];
};

type Stream = {
  t: TableInfo;
  plan: Plan;
  fields: string[];
  order: Order;
  where: (p: Params) => string;
  eqs: Map<string, Value | undefined>;
  filters: any[];
  limit: number | null;
  buffer: Record<string, any>[];
  last: (Value | undefined)[] | null;
  exhausted: boolean;
  returned: number;
  noted: boolean;
  search?: { query: string; field: string };
};

const decodeValue = (v: any): Value | undefined => (v !== null && typeof v === 'object' && '$undefined' in v ? undefined : jsonToConvex(v));

function fieldValue(doc: Record<string, any>, path: string): any {
  if (path === 'outstandingHold') return heldRun(doc);
  let r: any = doc;
  for (const p of path.split('.')) r = r !== null && typeof r === 'object' && !Array.isArray(r) ? r[p] : undefined;
  return r;
}

function evalFilter(doc: Record<string, any>, f: any): any {
  const two = (k: string) => [evalFilter(doc, f[k][0]), evalFilter(doc, f[k][1])];
  if ('$eq' in f) return compareValues(...(two('$eq') as [Value, Value])) === 0;
  if ('$neq' in f) return compareValues(...(two('$neq') as [Value, Value])) !== 0;
  if ('$and' in f) return f.$and.every((c: any) => evalFilter(doc, c));
  if ('$or' in f) return f.$or.some((c: any) => evalFilter(doc, c));
  if ('$not' in f) return !evalFilter(doc, f.$not);
  if ('$gt' in f) return compareValues(...(two('$gt') as [Value, Value])) > 0;
  if ('$gte' in f) return compareValues(...(two('$gte') as [Value, Value])) >= 0;
  if ('$lt' in f) return compareValues(...(two('$lt') as [Value, Value])) < 0;
  if ('$lte' in f) return compareValues(...(two('$lte') as [Value, Value])) <= 0;
  if ('$add' in f) return two('$add').reduce((a, b) => a + b);
  if ('$sub' in f) return two('$sub').reduce((a, b) => a - b);
  if ('$mul' in f) return two('$mul').reduce((a, b) => a * b);
  if ('$div' in f) return two('$div').reduce((a, b) => a / b);
  if ('$mod' in f) return two('$mod').reduce((a, b) => a % b);
  if ('$field' in f) return fieldValue(doc, f.$field);
  if ('$literal' in f) return decodeValue(f.$literal);
  throw new Error(`Unsupported filter ${JSON.stringify(f)}`);
}

function openStream(e: Exec, plan: Plan): Stream {
  const filters = plan.operators.filter((o): o is { filter: any } => 'filter' in o).map((o) => o.filter);
  const limitOp = plan.operators.find((o): o is { limit: number } => 'limit' in o);
  const limit = limitOp ? limitOp.limit : null;
  const src = plan.source;
  if (src.type === 'FullTableScan') {
    const t = tableFor(e.component, src.tableName);
    return { t, plan, fields: ['_creationTime', '_id'], order: src.order ?? 'asc', where: (p) => `tbl = ${p.add(t.key)}`, eqs: new Map(), filters, limit, buffer: [], last: null, exhausted: false, returned: 0, noted: false };
  }
  if (src.type === 'IndexRange') {
    const [tableName, indexName] = src.indexName.split('.');
    const t = tableFor(e.component, tableName);
    const fields = indexFields(t, indexName);
    const eqs = new Map<string, Value | undefined>();
    for (const r of src.range) if (r.type === 'Eq') eqs.set(r.fieldPath, decodeValue(r.value));
    const where = (p: Params) =>
      [
        `tbl = ${p.add(t.key)}`,
        ...src.range.map((r) => compare(p, r.fieldPath, ({ Eq: '=', Gt: '>', Gte: '>=', Lt: '<', Lte: '<=' } as const)[r.type], decodeValue(r.value))),
      ].join(' and ');
    return { t, plan, fields, order: src.order ?? 'asc', where, eqs, filters, limit, buffer: [], last: null, exhausted: false, returned: 0, noted: false };
  }
  // Search: one ranked query, then the operators' filters.
  const [tableName, indexName] = src.indexName.split('.');
  const t = tableFor(e.component, tableName);
  const index = t.searchIndexes.find((s) => s.name === indexName);
  if (!index) throw new Error(`Search index "${indexName}" is not declared on "${tableName}"`);
  const search = src.filters.find((f) => f.type === 'Search');
  const eqs = new Map<string, Value | undefined>();
  for (const f of src.filters) if (f.type === 'Eq') eqs.set(f.fieldPath, decodeValue(f.value));
  return {
    t,
    plan,
    fields: [],
    order: 'asc',
    where: (p) => [`tbl = ${p.add(t.key)}`, ...[...eqs].map(([k, v]) => compare(p, k, '=', v))].join(' and '),
    eqs,
    filters,
    limit,
    buffer: [],
    last: null,
    exhausted: false,
    returned: 0,
    noted: false,
    search: { query: String(search?.value ?? ''), field: index.searchField },
  };
}

async function fillStream(e: Exec, s: Stream) {
  const db = dbOf(e);
  if (s.search) {
    s.exhausted = true;
    const q = tsQuery(s.search.query);
    if (!q) return;
    const p = new Params();
    const where = s.where(p);
    const tq = `to_tsquery('simple', ${p.add(q)})`;
    const lim = Math.min(s.filters.length ? 1024 : (s.limit ?? 1024), 1024);
    const rows = (await db.unsafe(
      rankedSql('doc', where, s.search.field, tq, lim),
      p.values as never[],
    )) as unknown as Row[];
    s.buffer.push(...rows.map(toDoc));
    return;
  }
  const wanted = s.limit !== null && !s.filters.length ? s.limit - s.returned : s.returned === 0 ? 64 : 256;
  const batch = Math.max(1, Math.min(wanted, 1000));
  const p = new Params();
  let where = s.where(p);
  if (s.last) where += ` and ${after(p, s.fields, s.last, s.order)}`;
  const rows = (await db.unsafe(`select id, tbl, creation_time, doc from ${D()} where ${where} order by ${orderBy(s.fields, s.order)} limit ${batch}`, p.values as never[])) as unknown as Row[];
  if (rows.length < batch) s.exhausted = true;
  const docs = rows.map(toDoc);
  if (docs.length) s.last = s.fields.map((f) => fieldValue(docs[docs.length - 1], f));
  s.buffer.push(...docs);
}

function rankedSql(doc: string, where: string, field: string, tq: string, limit: number) {
  const vector = tsvExpr(field);
  return `select id, tbl, creation_time, ${doc} as doc from ${D()} where ${where} and ${vector} @@ ${tq} order by ts_rank(${vector}, ${tq}) desc, creation_time desc, id collate "C" desc limit ${limit}`;
}

/** The command menu checks access on ranked metadata before loading a body. */
export async function* projectedSearchRows<T extends TableNames, F extends keyof Doc<T> & string>(
  table: T, index: string, text: string, workspaceId: Id<'workspaces'>, fields: readonly F[],
) {
  const e = current();
  if (e.component) throw new Error('Workspace search belongs to the app');
  const t = tableFor('', table);
  const search = t.searchIndexes.find((s) => s.name === index && s.filterFields.includes('workspaceId'));
  if (!search) throw new Error(`No workspace search index ${table}.${index}`);
  await noteRangeRead(e, t, new Map([['workspaceId', workspaceId]]), []);
  const query = tsQuery(text);
  if (!query) return;
  const p = new Params();
  const where = `tbl = ${p.add(t.key)} and ${compare(p, 'workspaceId', '=', workspaceId)}`;
  const tq = `to_tsquery('simple', ${p.add(query)})`;
  const projected = fields.map((field) => { const key = `${p.add(field)}::text`; return `${key}, doc -> ${key}`; });
  const cols = `jsonb_strip_nulls(jsonb_build_object(${projected.join(', ')}))`;
  const rows = await dbOf(e).unsafe(rankedSql(cols, where, search.searchField, tq, 1024), p.values as never[]) as unknown as Row[];
  for (const row of rows) yield toDoc(row) as Pick<Doc<T>, F | '_id' | '_creationTime'>;
}

async function streamNext(e: Exec, s: Stream): Promise<Record<string, any> | null> {
  const doc = await nextMatch(e, s);
  // Note the read only once it succeeded: on failure the transaction may be aborted, and a
  // lookup here would replace the real error (a write conflict the caller retries).
  if (!s.noted || doc) {
    s.noted = true;
    await noteRangeRead(e, s.t, s.eqs, doc ? [doc] : []);
  }
  return doc;
}

async function nextMatch(e: Exec, s: Stream): Promise<Record<string, any> | null> {
  for (;;) {
    if (s.limit !== null && s.returned >= s.limit) return null;
    if (!s.buffer.length) {
      if (s.exhausted) return null;
      await fillStream(e, s);
      continue;
    }
    const doc = s.buffer.shift()!;
    if (s.filters.every((f) => evalFilter(doc, f))) {
      s.returned++;
      return doc;
    }
  }
}

function encodeCursor(keys: (Value | undefined)[]) {
  return JSON.stringify(keys.map((k) => (k === undefined ? null : JSON.stringify(convexToJson(k)))));
}
function decodeCursor(c: string, limit?: number): (Value | undefined)[] {
  return (JSON.parse(c) as (string | null)[]).slice(0, limit).map((k) => (k === null ? undefined : jsonToConvex(JSON.parse(k))));
}

/* A cursor from before KOB-61 holds its row's creation time cut to 15 digits. Cut upwards, it makes the next
   page skip the rows between it and the row; cut downwards, it makes the page repeat rows. The cursor's last key
   is the row's id, so take the time from a row in the same range. If no anchor is in range, only the cut time is left:
   move it one step of the 15th digit so that the page takes in more rows, not fewer. That can repeat a few
   rows and never skips one. `bound` says which end of the page the cursor is. */
async function exactCursor(db: Tx, s: Stream, keys: (Value | undefined)[], bound: 'start' | 'end'): Promise<(Value | undefined)[]> {
  const place = s.fields.indexOf('_creationTime');
  const id = keys[s.fields.indexOf('_id')];
  const saved = keys[place];
  if (place < 0 || typeof id !== 'string' || typeof saved !== 'number') return keys;
  const p = new Params(); const where = s.where(p);
  const [row] = (await db.unsafe(`select creation_time from ${D()} where ${where} and id = ${p.add(id)}`, p.values as never[])) as unknown as { creation_time: number }[];
  const step = 10 ** (Math.floor(Math.log10(Math.abs(saved))) - 14);
  // Earlier times take in more of an ascending page's start and of a descending page's end.
  const earlier = (s.order === 'asc') === (bound === 'start');
  const time = row ? Number(row.creation_time) : saved + (earlier ? -step : step);
  return keys.map((k, i) => (i === place ? time : k));
}

async function queryPage(
  e: Exec,
  a: { query: Plan; cursor: string | null; endCursor?: string | null; pageSize: number },
  exact = false,
) {
  if (++e.paginated > 1) throw new Error('Only a single paginated query (`.paginate()`) is allowed per function execution.');
  const s = openStream(e, a.query);
  if (s.search) throw new Error('Paginating a search is not supported');
  const db = dbOf(e);
  const page: Record<string, any>[] = [];
  let continueCursor = '_end_cursor';
  let isDone = false;
  if (a.cursor === '_end_cursor') return { page, isDone: true, continueCursor, splitCursor: null, pageStatus: null };
  const resume = (cursor: string | null | undefined, bound: 'start' | 'end') => {
    if (!cursor || cursor === '_end_cursor') return null;
    const keys = decodeCursor(cursor, bound === 'end' ? s.fields.length : undefined);
    return exact ? keys : exactCursor(db, s, keys, bound);
  };
  const [first, end] = await Promise.all([resume(a.cursor, 'start'), resume(a.endCursor, 'end')]);
  let lastKeys: (Value | undefined)[] | null = first;
  const scanned: Record<string, any>[] = [];
  for (;;) {
    const p = new Params();
    let where = s.where(p);
    if (lastKeys) where += ` and ${after(p, s.fields, lastKeys, s.order)}`;
    if (end) where += ` and ${upTo(p, s.fields, end, s.order)}`;
    const batch = end ? 500 : Math.max(a.pageSize - page.length, 1) * (s.filters.length ? 4 : 1) + 1;
    const rows = (await db.unsafe(`select id, tbl, creation_time, doc from ${D()} where ${where} order by ${orderBy(s.fields, s.order)} limit ${batch}`, p.values as never[])) as unknown as Row[];
    const docs = rows.map(toDoc);
    let stopped = false;
    for (const d of docs) {
      scanned.push(d);
      lastKeys = s.fields.map((f) => fieldValue(d, f));
      if (s.filters.every((f) => evalFilter(d, f))) page.push(d);
      if (!end && page.length >= a.pageSize) {
        stopped = true;
        break;
      }
    }
    if (stopped) {
      // More may follow: point the cursor at the last row read.
      const more = docs.indexOf(scanned[scanned.length - 1]) < docs.length - 1 || docs.length === batch;
      if (more) continueCursor = encodeCursor(lastKeys!);
      else isDone = true;
      break;
    }
    if (docs.length < batch) {
      if (end) continueCursor = a.endCursor!;
      isDone = !end;
      break;
    }
  }
  if (continueCursor === '_end_cursor') isDone = true;
  await noteRangeRead(e, s.t, s.eqs, page.length ? page : scanned);
  return { page, isDone, continueCursor, splitCursor: null, pageStatus: null };
}

/** Revision jobs write full-precision cursors. Thinning can delete the page's boundary row,
 * so resuming at the exact saved key also avoids revisiting the snapshots the job has kept. */
export async function revisionPage(docId: Id<'docs'>, cursor: string | null, cutoff?: number) {
  const range: RangeExpr[] = [{ type: 'Eq', fieldPath: 'docId', value: docId }];
  if (cutoff !== undefined) range.push({ type: 'Lt', fieldPath: 'createdAt', value: convexToJson(cutoff) });
  const indexName = cutoff === undefined ? 'docRevisions.by_docId_and_revision' : 'docRevisions.by_docId_and_createdAt';
  const query: Plan = { source: { type: 'IndexRange', indexName, range, order: 'desc' }, operators: [] };
  const result = await queryPage(current(), { query, cursor, pageSize: 50 }, true);
  return { ...result, page: result.page as Doc<'docRevisions'>[] };
}

/* ---------------------------------------------------------------- functions */

type FunctionPath = { component: string; udfPath: string };

function pathFromAddress(e: Exec | undefined, a: { name?: string; reference?: string; functionHandle?: string }): FunctionPath {
  const here = e?.component ?? '';
  if (a.functionHandle) {
    const [component, udfPath] = a.functionHandle.replace('function://', '').split(';');
    return { component, udfPath };
  }
  if (a.name) return { component: here, udfPath: a.name };
  if (a.reference) {
    // "_reference/childComponent/<name>/path/to/file/fn" -> component <name>, "path/to/file:fn"
    const parts = a.reference.split('/');
    const component = here ? `${here}/${parts[2]}` : parts[2];
    const rest = parts.slice(3);
    return { component, udfPath: `${rest.slice(0, -1).join('/')}:${rest[rest.length - 1]}` };
  }
  throw new Error('Unsupported function address');
}

export function pathOf(ref: any): FunctionPath {
  return pathFromAddress(undefined, getFunctionAddress(ref));
}

async function resolve(path: FunctionPath, kind: 'query' | 'mutation' | 'action' | 'any') {
  const [modulePath, exportName = 'default'] = path.udfPath.split(':');
  const load = cfg().modules[path.component];
  if (!load) throw new Error(`Unknown component "${path.component}"`);
  const mod = await load(modulePath);
  const func = mod?.[exportName];
  if (!func || typeof (func._handler ?? func) !== 'function') throw new Error(`Could not find function for '${path.udfPath}'`);
  if (kind === 'query' && !func.isQuery) throw new Error(`'${path.udfPath}' is not a query`);
  if (kind === 'mutation' && !func.isMutation) throw new Error(`'${path.udfPath}' is not a mutation`);
  if (kind === 'action' && !func.isAction) throw new Error(`'${path.udfPath}' is not an action`);
  return {
    func,
    handler: func._handler as (ctx: any, args: any) => any,
    args: func.exportArgs ? JSON.parse(func.exportArgs()) : { type: 'any' },
    returns: func.exportReturns ? JSON.parse(func.exportReturns()) : null,
  };
}

const authFor = (e: Exec) => ({
  // Auth stops at a component boundary, as in Convex.
  getUserIdentity: async () => (e.component ? null : e.root.identity),
});

/** What a function's ctx gets from the request: `auth`, and `client`, the caller's network address
 *  (`client.ip`, null when unknown) for per-client limits. Set by the transport, see server/clientAddress.ts. */
const requestContext = (e: Exec) => ({
  auth: authFor(e),
  client: { ip: e.root.client?.ip ?? null },
});

function checkArgs(validator: any, args: any, path: FunctionPath) {
  if (validator.type === 'any') return;
  try {
    validate(validator, args, '', true);
  } catch (err) {
    throw new Error(`ArgumentValidationError: ${(err as Error).message} (in ${path.udfPath})`);
  }
}

function checkReturn(validator: any, value: any, path: FunctionPath) {
  if (!validator) return;
  try {
    validate(validator, value);
  } catch (err) {
    throw new Error(`ReturnsValidationError: ${(err as Error).message} (in ${path.udfPath})`);
  }
}

/** Convex serializes a ConvexError's data on its way out of a function; callers get it back as a value. */
export function restoreError(thrown: unknown): unknown {
  const t = thrown as { data?: unknown } | null;
  if (t && typeof t === 'object' && Symbol.for('ConvexError') in t && typeof t.data === 'string') {
    try {
      t.data = jsonToConvex(JSON.parse(t.data));
    } catch {
      // not serialized; leave it
    }
  }
  return thrown;
}

const SERIALIZATION = new Set(['40001', '40P01']);
const MAX_ATTEMPTS = 16;
/** Mutations retried after a serialization conflict, by component ('app' for Atlas's own). */
export const conflicts = new Map<string, number>();
const isConflict = (err: unknown) => {
  const code = (err as { code?: string } | null)?.code;
  return !!code && SERIALIZATION.has(code);
};
const isWriteContention = (err: unknown) => isConflict(err) || (err as { code?: string } | null)?.code === '55P03';

/* Every write the engine makes begins its transaction `read write`, never with the connection's
   default. A pooled connection can carry a session-level `default_transaction_read_only = on` that
   another client left behind, and only an explicit `read write` overrides it: the incident behind
   KOB-50 was a leaked setting that failed every write for 100 seconds. Queries begin `read only`. */
const WRITE = 'read write';
const SERIALIZABLE_WRITE = 'isolation level serializable read write';

/* Every transaction the engine opens starts here, and reads doubles exactly (KOB-61). Supabase's configuration
   file sets `extra_float_digits = 0`. Postgres then prints a double with 15 significant digits, and postgres.js
   reads results as text, so a creation time such as 1761312345678.123 came back cut. A cursor built from it
   started the next page on the wrong side of the row the last one ended on. Above 0, Postgres prints the
   shortest text that reads back as the same double.
   The setting is made per transaction because Supavisor's transaction pooler gives each transaction a
   different server connection, so a startup parameter or a session `set` may not reach it. Casting to text
   does not help, as text follows the setting. Numeric keeps 15 digits whatever it is. */
const EXACT_FLOATS = 'set local extra_float_digits = 3';

function transact<T>(options: string, run: (tx: Tx) => Promise<T>, sql: Sql<Record<string, never>> = cfg().sql): Promise<T> {
  // The move to the Rust core freezes writes (server/freeze.ts): only a read-only transaction may start.
  if (writeRefused() && !options.endsWith('read only')) return Promise.reject(frozenError());
  return sql.begin(options, (tx) => {
    // Not awaited: it goes out ahead of the first query on the same connection, so it costs no round
    // trip. If it fails, the transaction's own queries fail too and report it; caught here, so a dropped
    // connection is not also an unhandled rejection, which would end the whole process.
    tx.unsafe(EXACT_FLOATS).execute().catch(() => {});
    return run(tx);
  }) as Promise<T>;
}

/** Run a query: inside `parent`'s transaction when nested, else in its own snapshot. */
export async function runQuery(root: Root, path: FunctionPath, args: Record<string, any>, parent?: Exec): Promise<any> {
  const r = await resolve(path, 'query');
  checkArgs(r.args, args, path);
  const go = async (tx: Tx, gate: Gate) => {
    const e = exec(root, 'query', path.component, tx, gate);
    const q = queryGeneric({ handler: (ctx: any, a: any) => r.handler({ ...ctx, ...requestContext(e) }, a) });
    const raw = await als.run(e, () => (q as any).invokeQuery(JSON.stringify(convexToJson([args])))).catch((err: unknown) => {
      throw restoreError(err) as Error;
    });
    return jsonToConvex(JSON.parse(raw));
  };
  const gate: Gate = { open: true, parent: parent?.tx ? parent.gate : null };
  let value;
  try {
    value = parent?.tx ? await go(dbOf(parent), gate) : await transact('isolation level repeatable read read only', (tx) => go(tx, gate));
  } finally {
    gate.open = false;
  }
  checkReturn(r.returns, value, path);
  return value;
}

/** A browser write's id: whose it is and the id the client gave it (write_receipts in sql.ts). */
export type WriteReceipt = { owner: string; opId: string };
type Receipt = WriteReceipt & { path: string };
type JobClaim = { id: string; token: string };
const RECEIPTS = () => `${cfg().schema ?? 'atlas'}.write_receipts`;
// These mutations return a credential once and otherwise keep only its hash.
const ONE_TIME_RESULTS = new Set(['devmode:connect', 'keys:create', 'keys:createWorkspaceKey', 'keys:startPairing', 'mcpOAuth:consent']);
/** How long a write's result is kept for a resend: far longer than any client retries. */
export const RECEIPT_TTL_MS = 24 * 60 * 60_000;

/** Run a mutation: in its own serializable transaction, or a savepoint inside `parent`'s. With a
 *  receipt, a write already committed under that id returns its first result without running again. */
export async function runMutation(root: Root, path: FunctionPath, args: Record<string, any>, parent?: Exec, receipt?: WriteReceipt): Promise<any> {
  const r = await resolve(path, 'mutation');
  checkArgs(r.args, args, path);
  const run = () => mutate(root, path.component, r.handler, args, parent, receipt && !parent ? { ...receipt, path: path.udfPath } : undefined);
  // Frozen for the move, a counter in a table no export carries still counts (server/freeze.ts).
  const value = writesFrozen() && keepsWriting(path.component, path.udfPath) ? await stillWriting(run) : await run();
  checkReturn(r.returns, value, path);
  return value;
}

/** Deletes receipts older than RECEIPT_TTL_MS, a bounded batch per run of the scheduled jobs. */
export async function cleanupWriteReceipts(sql: Sql<Record<string, never>>, schema: string, batch = 5000): Promise<number> {
  const rows = await transact(WRITE, async (tx) => {
    await tx.unsafe(
      `update ${schema}.write_receipts set result = 'null'::jsonb where (owner, op_id) in (select owner, op_id from ${schema}.write_receipts where path = any($1::text[]) and result <> 'null'::jsonb order by created_at limit $2)`,
      [[...ONE_TIME_RESULTS], batch],
    );
    return tx.unsafe(
      `delete from ${schema}.write_receipts where (owner, op_id) in (select owner, op_id from ${schema}.write_receipts where created_at < now() - make_interval(secs => $1) order by created_at limit $2) returning 1`,
      [RECEIPT_TTL_MS / 1000, batch],
    );
  }, sql);
  return rows.length;
}

/** Run a handler as a mutation without a module (tests' `t.run`). */
export async function runInlineMutation(root: Root, handler: (ctx: any) => any): Promise<any> {
  return await mutate(root, '', (ctx) => handler(ctx), {});
}

async function mutate(root: Root, component: string, handler: (ctx: any, args: any) => any, args: Record<string, any>, parent?: Exec, receipt?: Receipt, claim?: JobClaim & { check: (value: unknown) => void }): Promise<any> {
  const invoke = async (e: Exec) => {
    const m = mutationGeneric({ handler: (ctx: any, a: any) => handler({ ...ctx, ...requestContext(e) }, a) });
    const raw = await als.run(e, () => (m as any).invokeMutation(JSON.stringify(convexToJson([args])))).catch((err: unknown) => {
      throw restoreError(err) as Error;
    });
    return jsonToConvex(JSON.parse(raw));
  };
  if (parent?.tx && parent.kind === 'mutation') {
    const tx = dbOf(parent) as TransactionSql<Record<string, never>>;
    const gate: Gate = { open: true, parent: parent.gate };
    let e: Exec | undefined;
    const value = await tx.savepoint(async (sp) => {
      e = exec(root, 'mutation', component, sp, gate);
      const v = await invoke(e).catch((err: unknown) => {
        gate.open = false; // before the savepoint rolls back: nothing more from this call may write
        throw err as Error;
      });
      for (const [s, ts] of e.writes) for (const t of ts) addTo(parent.writes, s, t);
      parent.jobs.push(...e.jobs);
      return v;
    }).finally(() => { gate.open = false; }).catch(async (error: unknown) => {
      await rollback(e);
      throw error;
    });
    adoptRollback(parent, e);
    return value;
  }
  for (let attempt = 1; ; attempt++) {
    let e: Exec | null = null;
    let replayed: [string, string[]][] | null = null;
    let notices: Awaited<ReturnType<typeof topicsOf>> = [];
    let committing = false;
    root.conflict = null;
    const gate: Gate = { open: true, parent: null };
    try {
      const value = await transact(SERIALIZABLE_WRITE, async (tx) => {
        if (claim) {
          // Hold the claim while this mutation runs. Recovery and cancellation cannot settle it midway through.
          const owned = await tx.unsafe(
            `select 1 from ${D()} where id = $1 and doc->'state'->>'kind' = 'inProgress'
             and doc->'state'->>'claim' = $2 for update`, [claim.id, claim.token],
          );
          if (!owned.length) return null;
        }
        if (receipt) {
          const [prior] = (await tx.unsafe(`select path, result, writes from ${RECEIPTS()} where owner = $1 and op_id = $2`, [receipt.owner, receipt.opId])) as unknown as {
            path: string;
            result: JSONValue;
            writes: [string, string[]][];
          }[];
          if (prior) {
            if (prior.path !== receipt.path) throw new ConvexError({ code: 'bad_request', message: 'This operation id was already used for a different change.' });
            if (ONE_TIME_RESULTS.has(receipt.path)) throw new ConvexError({ code: 'conflict', message: 'This operation already issued its one-time credential. Start a new operation to get another.' });
            replayed = prior.writes;
            return jsonToConvex(prior.result);
          }
        }
        e = exec(root, 'mutation', component, tx, gate);
        const v = await invoke(e).catch((err: unknown) => {
          gate.open = false; // before the rollback: nothing more from this attempt may write
          throw err as Error;
        });
        if (claim) {
          claim.check(v);
          await setJob(tx, claim, { kind: 'success' });
        }
        notices = await topicsOf(e.writes, tx, root.topicHomes);
        if (receipt) {
          const writes = [...e.writes].map(([s, ts]) => [s, [...ts]]);
          // A copy of this write that commits first makes Postgres fail this insert with a conflict
          // (40001, as the select above read the key), so the retry replays that copy's result.
          await tx.unsafe(
            `insert into ${RECEIPTS()} (owner, op_id, path, result, writes) values ($1, $2, $3, $4::text::jsonb, $5::text::jsonb)`,
            [receipt.owner, receipt.opId, receipt.path, storedJson(convexToJson(ONE_TIME_RESULTS.has(receipt.path) ? null : v)), JSON.stringify(writes)],
          );
        }
        committing = true;
        return v;
      }).finally(() => { gate.open = false; });
      // A replay changes nothing, but the caller's views of what the first run wrote still refresh.
      for (const [s, ts] of (replayed ?? []) as [string, string[]][]) for (const t of ts) addTo(root.writes, s, t);
      const done = e as Exec | null;
      if (done) {
        done.rollback = undefined;
        await announce(notices);
        // Evidence for docs/contention.md: how often mutations collide in production.
        if (attempt >= 4) console.warn(`[engine] mutation in ${component || 'app'} committed after ${attempt} attempts`);
        for (const [s, ts] of done.writes) for (const t of ts) addTo(root.writes, s, t);
        for (const job of done.jobs) root.background.push(runJob(job));
      }
      return value;
    } catch (err) {
      const conflict = isConflict(err);
      // When the commit outcome is unknown, the durable upload intent lets the sweep check later.
      if (!committing || conflict) await rollback(e);
      if (conflict || isConflict(root.conflict)) {
        conflicts.set(component || 'app', (conflicts.get(component || 'app') ?? 0) + 1);
        if (attempt < MAX_ATTEMPTS) {
          // Exponential backoff with full jitter, so writers to the same rows spread out.
          await new Promise((res) => setTimeout(res, Math.random() * Math.min(400, 10 * 2 ** attempt)));
          continue;
        }
        console.warn(`[engine] mutation in ${component || 'app'} still conflicting after ${attempt} attempts`);
        // As Convex does on a hot document: give up with an error that says so.
        if (isConflict(err)) root.conflict = err;
        throw new ConvexError({ code: 'conflict', message: 'Busy: too many simultaneous changes to the same data. Try again.' });
      }
      throw err;
    }
  }
}

export async function runAction(root: Root, path: FunctionPath, args: Record<string, any>): Promise<any> {
  const r = await resolve(path, 'action');
  checkArgs(r.args, args, path);
  const e = exec(root, 'action', path.component, null);
  const a = actionGeneric({ handler: (ctx: any, x: any) => r.handler({ ...ctx, ...requestContext(e) }, x) });
  const raw = await als.run(e, () => (a as any).invokeAction(randomUUID(), JSON.stringify(convexToJson([args])))).catch((err: unknown) => {
      throw restoreError(err) as Error;
    });
  const value = jsonToConvex(JSON.parse(raw));
  checkReturn(r.returns, value, path);
  return value;
}

/** Run an HTTP action (a route's handler from convex/http.ts) for a request. */
export async function runHttp(root: Root, handler: (ctx: any, req: Request) => Promise<Response>, req: Request): Promise<Response> {
  const e = exec(root, 'http', '', null);
  const h = httpActionGeneric((ctx: any, request: Request) => handler({ ...ctx, ...requestContext(e) }, request));
  return await als.run(e, () => (h as any).invokeHttpAction(req));
}

/* ---------------------------------------------------------------- scheduler */

async function schedule(e: Exec, a: any): Promise<string> {
  const path = pathFromAddress(e, a);
  const doc = { name: path.udfPath, component: path.component, args: [jsonToConvex(a.args)], scheduledTime: a.ts * 1000, state: { kind: 'pending' } };
  const t = tableFor('', '_scheduled_functions');
  const id = newId(t.number);
  const write = async (tx: Tx) => {
    await tx.unsafe(`insert into ${D()} (id, tbl, creation_time, doc) values ($1, $2, $3, $4::text::jsonb)`, [id, t.key, creationTime(), storedJson(convexToJson(doc as never))]);
  };
  if (e.tx && e.kind === 'mutation') {
    await write(dbOf(e));
    e.jobs.push(id);
  } else {
    await transact(WRITE, write);
    e.root.background.push(runJob(id));
  }
  return id;
}

/** How long a running job's claim lasts without a heartbeat. A function runs for at most a
 *  minute (vercel.json), so a job whose lease has run out was killed with its instance. */
export const JOB_LEASE_MS = 2 * 60_000;
const HEARTBEAT_MS = 30_000;
/** A job interrupted this many times is not tried again. */
const MAX_INTERRUPTIONS = 3;
/** Finished jobs are kept this long, then purged by the sweep. */
export const JOB_RETENTION_MS = 7 * 24 * 60 * 60_000;
const FINISHED = `doc->'state'->>'kind' in ('success', 'failed', 'canceled')`;

async function setJob(tx: Tx, claim: JobClaim | string, state: Record<string, unknown>) {
  const id = typeof claim === 'string' ? claim : claim.id;
  const token = typeof claim === 'string' ? null : claim.token;
  await tx.unsafe(
    `update ${D()} set doc = jsonb_set(doc, '{state}', $3::text::jsonb) || jsonb_build_object('completedTime', $4::float8)
     where id = $1 and ($2::text is null or (doc->'state'->>'kind' = 'inProgress' and doc->'state'->>'claim' = $2))`,
    [id, token, storedJson(state), Date.now()],
  );
}

/** One promise per job this process is running. Each resolves when its job ends, however it ends. */
const runningJobs = new Set<Promise<void>>();

/** Wait until every job this process started has finished, including jobs they started. A test calls
 *  it before it drops its schema, as a job it scheduled may still be running. Roots made inside the
 *  server, such as the cron sweeps, give a test no other way to wait. */
export async function settleJobs(): Promise<void> {
  while (runningJobs.size) await Promise.all(runningJobs);
}

/** Run a scheduled job once it is due. Jobs run without a user, as in Convex. */
export async function runJob(id: string): Promise<void> {
  // A separate promise, so the job's own promise rejects exactly as it would untracked.
  let ended!: () => void;
  const running = new Promise<void>((resolve) => { ended = resolve; });
  runningJobs.add(running);
  try {
    await runDueJob(id);
  } finally {
    runningJobs.delete(running);
    ended();
  }
}

async function runDueJob(id: string): Promise<void> {
  const rows = (await cfg().sql.unsafe(`select doc from ${D()} where id = $1`, [id])) as unknown as { doc: any }[];
  const pending = rows[0]?.doc;
  if (!pending || pending.state?.kind !== 'pending') return;
  // Node counts a timer from the event loop's cached clock, so it can fire a few milliseconds before
  // Date.now() reaches the time. The claim below takes only a due job, and a job it skipped waited
  // for the next sweep (up to five minutes). So wait again until the job is due.
  for (let wait = pending.scheduledTime - Date.now(); wait > 0; wait = pending.scheduledTime - Date.now()) {
    if (wait > 25_000) return; // left for the sweeper (also if the clock went back meanwhile)
    await new Promise((res) => setTimeout(res, wait));
  }
  // Mutations lock their claim in the write transaction. Other jobs renew their lease while running.
  // The sweep settles expired claims after an instance stops.
  const claim = { id, token: randomUUID() };
  const lease = () => JSON.stringify({ kind: 'inProgress', claim: claim.token, leaseUntil: Date.now() + JOB_LEASE_MS });
  const claimed = (await transact(WRITE, (tx) =>
    tx.unsafe(`update ${D()} set doc = jsonb_set(doc, '{state}', $2::text::jsonb) where id = $1 and doc->'state'->>'kind' = 'pending' and (doc->>'scheduledTime')::float8 <= $3 returning doc`, [id, lease(), Date.now()]),
  )) as unknown as { doc: any }[];
  const job = claimed[0]?.doc;
  if (!job) return;
  const root = newRoot(null);
  root.scheduledFunctionId = id;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  try {
    try {
      const path = { component: job.component ?? '', udfPath: job.name };
      const args = jsonToConvex(job.args[0]) as Record<string, any>;
      const r = await resolve(path, 'any');
      if (r.func.isMutation) {
        checkArgs(r.args, args, path);
        await mutate(root, path.component, r.handler, args, undefined, undefined, {
          ...claim, check: (value) => checkReturn(r.returns, value, path),
        });
        return;
      }
      heartbeat = setInterval(() => {
        transact(WRITE, (tx) => tx.unsafe(
          `update ${D()} set doc = jsonb_set(doc, '{state}', $3::text::jsonb)
           where id = $1 and doc->'state'->>'kind' = 'inProgress' and doc->'state'->>'claim' = $2`,
          [id, claim.token, lease()],
        )).catch((err) => console.error(`[jobs] heartbeat for ${job.name} failed`, err));
      }, HEARTBEAT_MS);
      heartbeat.unref?.();
      if (r.func.isQuery) await runQuery(root, path, args);
      else await runAction(root, path, args);
    } catch (err) {
      console.error(`Scheduled function ${job.name} failed`, err);
      if (!(await retryDeletionJob(claim, job, root, err))) {
        await transact(WRITE, (tx) => setJob(tx, claim, { kind: 'failed', error: String((err as Error)?.message ?? err).slice(0, 500) }));
      }
      return;
    }
    await transact(WRITE, (tx) => setJob(tx, claim, { kind: 'success' }));
  } finally {
    clearInterval(heartbeat);
    await Promise.allSettled(root.background);
  }
}

/** Settle jobs whose instance died mid-run (their lease ran out). A query or mutation rolled back
 *  with the instance, so it is run again; an action may have done part of its work, so, as in
 *  Convex, it is not repeated and is marked failed. Jobs claimed before leases existed have none:
 *  they count as expired once they are a lease past their scheduled time. */
export async function recoverJobs(limit = 50): Promise<number> {
  const now = Date.now();
  const rows = (await cfg().sql.unsafe(
    `select id, doc from ${D()} where tbl = '_scheduled_functions' and doc->'state'->>'kind' = 'inProgress'
       and coalesce((doc->'state'->>'leaseUntil')::float8, (doc->>'scheduledTime')::float8 + $2) < $1 limit ${limit}`,
    [now, JOB_LEASE_MS],
  )) as unknown as { id: string; doc: any }[];
  let settled = 0;
  for (const { id, doc } of rows) {
    const interrupted = (Number(doc.interrupted) || 0) + 1;
    let retry = interrupted < MAX_INTERRUPTIONS;
    if (retry) {
      try {
        retry = !(await resolve({ component: doc.component ?? '', udfPath: doc.name }, 'any')).func.isAction;
      } catch {
        retry = false;
      }
    }
    const state = retry ? { kind: 'pending' } : { kind: 'failed', error: 'Interrupted: the job stopped before it finished.' };
    const settle = (tx: Tx) =>
      tx.unsafe(
        `update ${D()} set doc = jsonb_set(doc, '{state}', $2::text::jsonb) || jsonb_build_object('interrupted', $3::int${retry ? '' : `, 'completedTime', $5::float8`})
           where id = (select id from ${D()} where id = $1 and doc->'state' = $4::text::jsonb for update skip locked)`,
        retry ? [id, JSON.stringify(state), interrupted, JSON.stringify(doc.state)]
          : [id, JSON.stringify(state), interrupted, JSON.stringify(doc.state), now],
      );
    const importId = !retry && !doc.component && doc.name === 'databaseImports:work' ? doc.args?.[0]?.importId : undefined;
    let changed = false;
    if (typeof importId === 'string') {
      const root = newRoot(null);
      root.scheduledFunctionId = id;
      await runInlineMutation(root, async () => {
        const e = current();
        const result = await settle(dbOf(e));
        changed = result.count > 0;
        if (changed) await runMutation(root, { component: '', udfPath: 'databaseImports:stop' }, {
            importId, message: 'The import stopped before it finished.',
          }, e);
      });
      await Promise.allSettled(root.background);
    } else changed = (await transact(WRITE, settle)).count > 0;
    if (changed) {
      settled++;
      console.warn(`[jobs] ${doc.name} was interrupted (${interrupted}); ${retry ? 'running it again' : 'marked failed'}`);
    }
  }
  return settled;
}

/** Delete finished jobs older than the retention, a batch at a time. */
export async function purgeJobs(limit = 500): Promise<number> {
  const rows = await transact(WRITE, (tx) =>
    tx.unsafe(
      `delete from ${D()} where id in (select id from ${D()} where tbl = '_scheduled_functions' and ${FINISHED}
         and coalesce((doc->>'completedTime')::float8, (doc->>'scheduledTime')::float8) < $1 limit ${limit})`,
      [Date.now() - JOB_RETENTION_MS],
    ),
  );
  return rows.count;
}

/** Run every job that is due (for a periodic sweep), after settling interrupted ones. */
export async function runDueJobs(limit = 20): Promise<number> {
  await recoverJobs().catch((err) => console.error('[jobs] recovering interrupted jobs failed', err));
  const rows = (await cfg().sql.unsafe(
    `select id from ${D()} where tbl = '_scheduled_functions' and doc->'state'->>'kind' = 'pending' and (doc->>'scheduledTime')::float8 <= $1 order by (doc->>'scheduledTime')::float8 limit ${limit}`,
    [Date.now()],
  )) as unknown as { id: string }[];
  await Promise.allSettled(rows.map((r) => runJob(r.id)));
  await purgeJobs().catch((err) => console.error('[jobs] purging finished jobs failed', err));
  return rows.length;
}

/* ---------------------------------------------------------------- syscalls */

function syscall(op: string, json: string): string {
  const e = current();
  const a = JSON.parse(json);
  switch (op) {
    case '1.0/queryStream': {
      const id = e.nextStream++;
      e.streams.set(id, openStream(e, a.query));
      return JSON.stringify({ queryId: id });
    }
    case '1.0/queryCleanup':
      e.streams.delete(a.queryId);
      return JSON.stringify({});
    case '1.0/db/normalizeId': {
      const t = tableByNumber(tableNumberOf(a.idString));
      let want: TableInfo | null = null;
      try {
        want = tableFor(e.component, a.table);
      } catch {
        want = null;
      }
      return JSON.stringify({ id: t && want && t.key === want.key ? a.idString : null });
    }
    case '1.0/getSnapshotTs':
      return JSON.stringify(convexToJson(BigInt(Date.now()) * 1_000_000n));
    default:
      throw new Error(`Unsupported syscall ${op}`);
  }
}

async function asyncSyscall(op: string, json: string): Promise<string> {
  const e = current();
  const a = JSON.parse(json);
  const out = (v: unknown) => JSON.stringify(convexToJson(v as never));
  switch (op) {
    case '1.0/get': {
      const t = tableOfId(e, a.id, a.table);
      const row = await readRow(e, a.id);
      if (!row || row.tbl !== t.key) return out(null);
      const doc = toDoc(row);
      await noteDocRead(e, t, doc);
      return out(doc);
    }
    case '1.0/queryStreamNext': {
      const s = e.streams.get(a.queryId);
      if (!s) throw new Error('Unknown query');
      const value = await streamNext(e, s);
      return out(value === null ? { value: null, done: true } : { value, done: false });
    }
    case '1.0/queryPage':
      return out(await queryPage(e, a));
    case '1.0/count': {
      const t = tableFor(e.component, a.table);
      const rows = (await dbOf(e).unsafe(`select count(*)::int as n from ${D()} where tbl = $1`, [t.key])) as unknown as { n: number }[];
      addTo(e.root.reads, 'global', t.key);
      return JSON.stringify(rows[0].n);
    }
    case '1.0/insert': {
      const tx = needTx(e);
      const t = tableFor(e.component, a.table);
      const fields = systemFree(jsonToConvex(a.value) as Record<string, any>);
      check(t, fields);
      const id = newId(t.number);
      await tx.unsafe(`insert into ${D()} (id, tbl, creation_time, doc) values ($1, $2, $3, $4::text::jsonb)`, [id, t.key, creationTime(), storedJson(convexToJson(fields as never))]);
      await noteWrite(e, t, { ...fields, _id: id });
      return JSON.stringify({ _id: id });
    }
    case '1.0/shallowMerge':
    case '1.0/replace': {
      const tx = needTx(e);
      const t = tableOfId(e, a.id, a.table);
      const row = await readRow(e, a.id);
      if (!row || row.tbl !== t.key) throw new Error(`${op === '1.0/replace' ? 'Replace' : 'Patch'} on non-existent document with ID "${a.id}"`);
      const before = toDoc(row);
      const incoming = a.value as Record<string, any>;
      for (const k of ['_id', '_creationTime']) {
        if (incoming[k] !== undefined && JSON.stringify(incoming[k]) !== JSON.stringify(convexToJson(before[k] as never))) throw new Error(`Provided \`${k}\` does not match the document`);
        delete incoming[k];
      }
      const next: Record<string, any> = op === '1.0/replace' ? {} : systemFree(before);
      for (const [k, v] of Object.entries(incoming)) {
        const val = decodeValue(v);
        if (val === undefined) delete next[k];
        else next[k] = val;
      }
      check(t, next);
      await tx.unsafe(`update ${D()} set doc = $2::text::jsonb where id = $1`, [a.id, storedJson(convexToJson(next as never))]);
      await noteWrite(e, t, before, { ...next, _id: a.id });
      return JSON.stringify({});
    }
    case '1.0/remove': {
      const tx = needTx(e);
      const t = tableOfId(e, a.id, a.table);
      const row = await readRow(e, a.id);
      if (!row || row.tbl !== t.key) throw new Error('Delete on non-existent doc');
      await tx.unsafe(`delete from ${D()} where id = $1`, [a.id]);
      await noteWrite(e, t, toDoc(row));
      return JSON.stringify({});
    }
    case '1.0/runUdf': {
      const path = pathFromAddress(e, a);
      const args = jsonToConvex(a.args) as Record<string, any>;
      if (a.udfType === 'mutation') return out(await runMutation(e.root, path, args, e));
      return out(await runQuery(e.root, path, args, e));
    }
    case '1.0/actions/query':
      return out(await runQuery(e.root, pathFromAddress(e, a), jsonToConvex(a.args) as Record<string, any>));
    case '1.0/actions/mutation':
      return out(await runMutation(e.root, pathFromAddress(e, a), jsonToConvex(a.args) as Record<string, any>));
    case '1.0/actions/action':
      return out(await runAction(e.root, pathFromAddress(e, a), jsonToConvex(a.args) as Record<string, any>));
    case '1.0/schedule':
    case '1.0/actions/schedule':
      return out(await schedule(e, a));
    case '1.0/cancel_job':
    case '1.0/actions/cancel_job':
      if (e.tx && e.kind === 'mutation') await setJob(dbOf(e), a.id, { kind: 'canceled' });
      else await transact(WRITE, (tx) => setJob(tx, a.id, { kind: 'canceled' }));
      return out({});
    case '1.0/createFunctionHandle': {
      const p = pathFromAddress(e, a);
      return out(`function://${p.component};${p.udfPath}`);
    }
    case '1.0/storageGenerateUploadUrl':
      // An upload link must name its owner, target and workspace (mintUploadUrl). Nothing calls this bare form.
      throw new Error('Upload links need an owner, a target and a workspace');
    case '1.0/storageGetUrl': {
      const row = await readRow(e, a.storageId);
      const s = cfg().storage;
      if (!row || row.tbl !== '_storage' || row.doc.ambiguousClaims === true || !s) return out(null);
      return out(s.publicUrl(String((row.doc as any).path), a.storageId, {
        identity: e.root.identity,
        credential: e.root.credential,
      }));
    }
    case '1.0/storageGetMetadata': {
      const row = await readRow(e, a.storageId);
      if (!row || row.tbl !== '_storage') return out(null);
      const d = row.doc as any;
      return out({ storageId: row.id, sha256: d.sha256, size: d.size, contentType: d.contentType ?? null });
    }
    case '1.0/storageDelete': {
      const row = await readRow(e, a.storageId);
      if (!row || row.tbl !== '_storage') return out({});
      const file = storedFileOf({ ...(row.doc as Record<string, any>) });
      const remove = async (db: Tx) => {
        await db.unsafe(`delete from ${D()} where id = $1`, [a.storageId]);
        await cfg().storage?.remove(db, file);
      };
      // The metadata and the bytes' removal commit together, whether or not a transaction is open.
      if (e.tx) await remove(dbOf(e));
      else await transact(WRITE, remove);
      return out({});
    }
    case '1.0/getFunctionMetadata':
      return out({ name: 'unknown', componentPath: e.component });
    case '1.0/getRequestMetadata':
      return out({ ip: null, userAgent: null, requestId: currentRequestId() ?? randomUUID(), scheduledFunctionId: e.root.scheduledFunctionId ?? null, authToken: null });
    case '1.0/getDeploymentMetadata':
      return out({ name: 'atlas', region: 'ap-south-1', class: 's16' });
    case '1.0/auditLog':
      return out(null);
    default:
      throw new Error(`Unsupported async syscall ${op}`);
  }
}

async function asyncSyscallNoting(op: string, json: string): Promise<string> {
  try {
    return await asyncSyscall(op, json);
  } catch (err) {
    if (isWriteContention(err)) {
      const e = als.getStore();
      if (e) e.root.conflict = err;
    }
    throw err;
  }
}

function installGlobal() {
  (globalThis as any).Convex = {
    syscall,
    asyncSyscall: asyncSyscallNoting,
    jsSyscall: async (op: string) => {
      throw new Error(`Unsupported js syscall ${op}`);
    },
  };
}

/** A link to upload one file for `grant`: single use, and only for that target. */
export async function mintUploadUrl(grant: UploadGrant): Promise<string> {
  const s = cfg().storage;
  if (!s) throw new Error('File storage is not configured');
  return s.uploadUrl(grant);
}

/** The metadata of one stored file, as `_storage` documents hold it. */
export type UploadRecord = {
  path: string;
  store: StoreName;
  key: string;
  workspaceId: string;
  owner: string;
  size: number;
  sha256: string;
  contentType: string | null;
  grant?: UploadGrant;
};

/** Insert a `_storage` row for stored bytes (used by the upload endpoint and copies). */
export async function recordUpload(meta: UploadRecord): Promise<string> {
  if (writesFrozen()) throw frozenError();
  const active = als.getStore();
  const db = active?.kind === 'mutation' ? dbOf(active) : cfg().sql;
  const t = tableFor('', '_storage');
  const id = newId(t.number);
  await db.unsafe(`insert into ${D()} (id, tbl, creation_time, doc) values ($1, '_storage', $2, $3::text::jsonb)`, [id, creationTime(), storedJson(meta)]);
  return id;
}

/** Copy a stored file's bytes for a new owner in `target`'s workspace (template attachments). */
export async function copyStoredFile(storageId: string, target: { workspaceId: string; owner: string }): Promise<string> {
  return (await copyStoredFiles([storageId], target))[0];
}

/** Up to `limit` stored files recorded against a workspace, by the `storage_by_workspace` index. For
 *  deleting a workspace (convex/lib/purge.ts): a file no media row claims is in none of the tables the
 *  purge walks. Each is then removed with `ctx.storage.delete`, so its bytes go through the blob ledger. */
export async function storedFilesIn(workspaceId: string, limit: number): Promise<{ id: string; size: number }[]> {
  const e = current();
  const rows = (await dbOf(e).unsafe(`select id, doc->>'size' as size from ${D()} where tbl = '_storage' and doc->>'workspaceId' = $1 order by id limit $2::int`, [workspaceId, Math.max(0, Math.floor(limit))])) as unknown as { id: string; size: string | null }[];
  return rows.map((r) => ({ id: r.id, size: Number(r.size ?? 0) }));
}

/** Commit upload bytes, storage metadata and its ACL association in one mutation. */
export async function runStorageMutation(root: Root, handler: (ctx: any, tx: Tx) => Promise<any>): Promise<any> {
  return runInlineMutation(root, (ctx) => handler(ctx, dbOf(current())));
}

export { makeFunctionReference };

/** Remember that the file was inaccessible before one of its claims was removed. */
export async function blockAmbiguousFile(storageId: string): Promise<void> {
  await dbOf(current()).unsafe(`update ${D()} set doc = doc || '{"ambiguousClaims":true}'::jsonb where id = $1 and tbl = '_storage' and not doc @> '{"ambiguousClaims":true}'::jsonb`, [storageId]);
}

/** Move storage accounting for an already claimed file and discard the old upload authority. */
export async function moveStoredFileWorkspace(storageId: string, workspaceId: string): Promise<void> {
  const e = current();
  await dbOf(e).unsafe(`update ${D()} set doc = jsonb_set(doc - 'owner' - 'grant', '{workspaceId}', to_jsonb($2::text)) where id = $1 and tbl = '_storage'`, [storageId, workspaceId]);
}

/** Bounded reverse-dependency lookup for computed refreshes after an authorized write. */
export async function databaseDependents(rowIds: string[]) {
  const e = current();
  if (!rowIds.length || rowIds.length > 500) throw new Error('Invalid refresh rows');
  const rows = await dbOf(e).unsafe(`with recursive affected(id) as (
    select unnest($1::text[])
    union select edge.doc->>'sourceId' from affected a
      join ${D()} edge on edge.tbl = 'databaseRelationEdges' and edge.doc->>'targetId' = a.id
      join ${D()} source on source.tbl = 'databaseRows' and source.id = edge.doc->>'sourceId'
      join ${D()} database on database.tbl = 'databases' and database.id = source.doc->>'databaseId'
      where database.doc->'computedRelations' @> jsonb_build_array(edge.doc->>'propertyId')
  ) select d.id, d.creation_time, d.doc from affected a join ${D()} d on d.tbl = 'databaseRows' and d.id = a.id limit 50001`, [rowIds]);
  if (rows.length > 50000) throw new Error('Computed refresh limit reached');
  return rows.map(r => ({ ...r.doc, _id: r.id, _creationTime: Number(r.creation_time) })) as DatabaseRow[];
}

/** Refresh a visible computed cell without persisting page-only computed values. */
export async function announceDatabaseRows(rows: DatabaseRow[]) {
  const e = current();
  needTx(e);
  const table = tableFor(e.component, 'databaseRows');
  for (const row of rows) await noteWrite(e, table, row);
}

/** Relation labels depend on target rows even when no computed property uses them. */
export async function announceRelationSources(rowIds: string[]) {
  const e = current();
  needTx(e);
  if (rowIds.length > 500) throw new Error('Invalid relation refresh');
  const sources = await dbOf(e).unsafe(`select distinct source.id, source.doc->>'databaseId' as database_id, source.doc->>'workspaceId' as workspace_id
    from ${D()} edge join ${D()} source on source.tbl = 'databaseRows' and source.id = edge.doc->>'sourceId'
    where edge.tbl = 'databaseRelationEdges' and edge.doc->>'targetId' = any($1::text[])`, [rowIds]);
  const table = tableFor(e.component, 'databaseRows');
  for (const source of sources) await noteWrite(e, table, { _id: source.id, databaseId: source.database_id, workspaceId: source.workspace_id });
}

/** Drop derived cells when no saved SQL view needs them. */
export async function clearDatabaseComputed(databaseId: string, propertyIds: string[]) {
  const e = current();
  const tx = needTx(e);
  if (!propertyIds.length || propertyIds.length > 100) return;
  await tx.unsafe(`update ${D()} set doc = jsonb_set(jsonb_set(doc, '{values}', (doc->'values') - $2::text[]), '{computedErrors}', coalesce(doc->'computedErrors', '{}'::jsonb) - $2::text[]) where tbl = 'databaseRows' and doc->>'databaseId' = $1`, [databaseId, propertyIds]);
}

async function rollback(e: Exec | null | undefined) {
  for (const cleanup of e?.rollback ?? []) {
    try { await cleanup(); } catch (error) { console.error('[engine] mutation rollback cleanup failed', error); }
  }
}

function adoptRollback(parent: Exec, child: Exec | undefined) {
  if (child?.rollback) (parent.rollback ??= []).push(...child.rollback);
}

/** Copy a batch of stored files in the current mutation, keeping the input order. */
export async function copyStoredFiles(storageIds: string[], target: { workspaceId: string; owner: string }): Promise<string[]> {
  const e = current();
  const sources: StoredFile[] = [];
  for (const id of storageIds) {
    const row = await readRow(e, id);
    if (!row || row.tbl !== '_storage' || row.doc.ambiguousClaims === true) throw new Error('No such template attachment');
    sources.push(storedFileOf({ ...(row.doc as Record<string, any>) }));
  }
  const s = cfg().storage;
  if (!s) throw new Error('File storage is not configured');
  const copies = await s.copy(needTx(e), sources, target.workspaceId, (cleanup) => (e.rollback ??= []).push(cleanup));
  const ids: string[] = [];
  for (const [index, source] of sources.entries()) {
    ids.push(await recordUpload({ ...copies[index], ...target, size: source.size, sha256: source.sha256, contentType: source.contentType }));
  }
  return ids;
}

/** A predecessor from before imports recorded their current worker may have already handed off. */
export async function hasLaterImportWorker(importId: string, predecessor: string): Promise<boolean> {
  const [row] = await needTx(current()).unsafe(`select exists (
    select 1 from ${D()} next join ${D()} old on old.id = $2
    where next.tbl = '_scheduled_functions' and next.doc->>'name' = 'databaseImports:work'
      and next.doc#>>'{args,0,importId}' = $1 and next.doc->'state'->>'kind' in ('pending', 'inProgress')
      and (next.creation_time, next.id) > (old.creation_time, old.id)) as found`, [importId, predecessor]);
  return row.found;
}

/** Charge both pairing buckets together, using the rows written by the previous limiter. */
export async function spendPairingAttempt(caller: string, now: number) {
  const tx = needTx(current());
  const period = 60_000;
  const pairing = "tbl = 'rateLimiter/rateLimits' and doc->>'name' in ('redeemPairing', 'redeemPairingAll')";
  await tx.unsafe(`delete from ${D()} where id in (
    select id from ${D()} where ${pairing} and (doc->>'ts')::float8 <= $1
    order by (doc->>'ts')::float8, id limit 32)`, [now - period]);
  type Bucket = { name: string; key?: string; shard: number; value: number; ts: number };
  const read = async (name: string, key: string | undefined, capacity: number) => {
    const [row] = await tx.unsafe<{ id: string; doc: Bucket }[]>(`select id, doc from ${D()} where ${pairing}
      and doc->>'name' = $1 and coalesce(doc->>'key', '') = $2 and doc->>'shard' = '0'`, [name, key ?? '']);
    const held = row?.doc.value ?? capacity;
    const ts = row?.doc.ts ?? now;
    const balance = Math.min(capacity, held + Math.max(0, now - ts) * (capacity / period));
    return { id: row?.id, name, key, ts, balance };
  };
  const global = await read('redeemPairingAll', undefined, 200);
  const local = await read('redeemPairing', caller, 20);
  const admitted = global.balance >= 1 && local.balance >= 1;
  for (const bucket of [global, local]) {
    if (!admitted && bucket.ts <= now) continue;
    const doc = storedJson({ name: bucket.name, key: bucket.key, shard: 0, value: bucket.balance - Number(admitted), ts: now });
    if (bucket.id) await tx.unsafe(`update ${D()} set doc = $2::text::jsonb where id = $1`, [bucket.id, doc]);
    else await tx.unsafe(`insert into ${D()} (id, tbl, creation_time, doc) values ($1, 'rateLimiter/rateLimits', $2, $3::text::jsonb)`,
      [newId(tableFor('rateLimiter', 'rateLimits').number), creationTime(), doc]);
  }
  return admitted;
}

// Retry these mutations after a confirmed rollback. A later sweep runs the same job id.
const DELETION_RETRY_DELAYS = [60_000, 120_000, 240_000];

async function retryDeletionJob(claim: JobClaim, job: { component?: string; name: string; deletionRetries?: number }, root: Root, error: unknown) {
  if (job.component || (job.name !== 'workspaceDeletion:due' && job.name !== 'accountDeletion:due')) return false;
  const retries = job.deletionRetries ?? 0;
  const delay = DELETION_RETRY_DELAYS[retries];
  if (!delay || !(isWriteContention(error) || isWriteContention(root.conflict))) return false;
  await transact(WRITE, (tx) => tx.unsafe(
    `update ${D()} set doc = doc || jsonb_build_object('state', jsonb_build_object('kind', 'pending'), 'deletionRetries', $2::int, 'scheduledTime', $3::float8)
       where id = $1 and doc->'state'->>'kind' = 'inProgress' and coalesce((doc->>'deletionRetries')::int, 0) = $4
       and doc->'state'->>'claim' = $5`,
    [claim.id, retries + 1, Date.now() + delay, retries, claim.token],
  ));
  return true;
}
