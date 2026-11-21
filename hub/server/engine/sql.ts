// How Convex documents, indexes and searches map onto Postgres.
//
// One table holds every document: `atlas.documents (id, tbl, creation_time, doc)`,
// with `doc` the document's fields in Convex's JSON encoding. Each Convex index is
// a partial expression index over the fields it names (missing fields sort first,
// as `undefined` does in Convex), followed by creation_time and id. Each search
// index is a GIN index over the searched field's text.
import { createHash } from 'node:crypto';
import { convexToJson, type Value } from 'convex/values';
import { allTables, type TableInfo } from './registry';


const quoteLit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** SQL for a document field: `_id` and `_creationTime` are columns, the rest jsonb paths. */
export function fieldExpr(path: string): string {
  if (path === '_id') return 'id';
  if (path === '_creationTime') return 'creation_time';
  return 'doc' + path.split('.').map((p) => `->${quoteLit(p)}`).join('');
}

// SQLite's index keys use a kind tag, then a scalar value. PostgreSQL JSONB strings use the
// database collation, even with COLLATE on the JSONB expression, so compare their text explicitly.
function indexKey(path: string, expr: string): string[] {
  if (path === '_id') return [`(${expr} collate "C")`];
  if (path === '_creationTime') return [expr];
  const type = `jsonb_typeof(${expr})`;
  return [
    `(case ${type} when 'null' then 1 when 'number' then 2 when 'boolean' then 3 when 'string' then 4 when 'array' then 5 when 'object' then 6 else 0 end)`,
    `(case when ${type} in ('number', 'boolean') then ${expr} else 'null'::jsonb end)`,
    `((case when ${type} in ('string', 'array', 'object') then ${expr} #>> '{}' else '' end) collate "C")`,
  ];
}

const textExpr = (path: string) =>
  `coalesce(doc${path.split('.').map((p, i, a) => (i === a.length - 1 ? `->>${quoteLit(p)}` : `->${quoteLit(p)}`)).join('')}, '')`;
// Only the start of a field is indexed: a long field of distinct tokens (a pasted log, an
// encoded blob) would otherwise exceed Postgres's 1 MB tsvector limit and fail the write.
export const SEARCH_INDEX_CHARS = 100_000;
export const tsvExpr = (path: string) => `to_tsvector('simple', left(${textExpr(path)}, ${SEARCH_INDEX_CHARS}))`;
// The scope lexeme starts with punctuation that tsQuery never emits, so it
// cannot make an ordinary title/text search match the database ID itself.
export const databaseSearchExpr = () => `(${tsvExpr('searchText')} || array_to_tsvector(array['~database:' || coalesce(doc->>'databaseId', '')]))`;

function indexName(prefix: string, tbl: string, name: string) {
  const plain = `${prefix}_${tbl.replace(/[^a-zA-Z0-9]/g, '_')}_${name}`.toLowerCase();
  if (plain.length <= 60) return plain;
  return `${prefix}_${createHash('sha1').update(`${tbl}.${name}`).digest('hex').slice(0, 20)}`;
}

/** The whole schema as separate statements, each idempotent. */
export function ddlStatements(schema = 'atlas'): string[] {
  const DOCS = `${schema}.documents`;
  const out = [
    // Only when missing: a role that owns the schema need not be allowed to create schemas.
    `do $$ begin if not exists (select 1 from pg_namespace where nspname = '${schema}') then create schema ${schema}; end if; end $$;`,
    `create table if not exists ${DOCS} (
  id text primary key,
  tbl text not null,
  creation_time double precision not null,
  doc jsonb not null
);`,
    `create index if not exists documents_by_creation_time_c on ${DOCS} (tbl, creation_time, id collate "C");`,
    `drop index if exists ${schema}.documents_by_creation_time;`,
    `create index if not exists database_rows_values on ${DOCS} using gin ((doc->'values') jsonb_path_ops) where tbl = 'databaseRows';`,
    `create index if not exists database_rows_ancestors on ${DOCS} using gin ((doc->'ancestors') jsonb_path_ops) where tbl = 'databaseRows';`,
    `create index if not exists database_rows_order on ${DOCS} ((doc->>'databaseId'), ((doc->>'order')::double precision), id) where tbl = 'databaseRows';`,
    `create index if not exists database_rows_search_scope on ${DOCS} using gin (${databaseSearchExpr()}) where tbl = 'databaseRows';`,
    `alter table ${DOCS} enable row level security;`,
    // File storage: the bytes of ctx.storage uploads (see server/files.ts).
    `create table if not exists ${schema}.files (
  id text primary key,
  content bytea not null,
  content_type text not null,
  size integer not null,
  created_at timestamptz not null default now()
);`,
    `alter table ${schema}.files enable row level security;`,
    // Resumable uploads stay private; each HTTP request carries only one small chunk.
    `create table if not exists ${schema}.file_uploads (
  id text primary key,
  key_hash text not null,
  owner_hash text not null,
  doc_id text not null,
  member_id text not null,
  workspace_id text not null,
  name text not null,
  content_type text not null,
  size integer not null check (size between 0 and 104857600),
  sha256 text not null,
  next_index integer not null default 0,
  received_bytes integer not null default 0,
  storage_id text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);`,
    `create index if not exists file_uploads_by_expiry on ${schema}.file_uploads (expires_at);`,
    `create index if not exists file_uploads_by_owner on ${schema}.file_uploads (owner_hash, expires_at);`,
    `alter table ${schema}.file_uploads enable row level security;`,
    `create table if not exists ${schema}.file_upload_chunks (
  upload_id text not null references ${schema}.file_uploads(id) on delete cascade,
  chunk_index integer not null check (chunk_index >= 0),
  content bytea not null check (octet_length(content) between 1 and 1048576),
  sha256 text not null,
  primary key (upload_id, chunk_index)
);`,
    `alter table ${schema}.file_upload_chunks enable row level security;`,
    // Upload links are single use: a nonce is claimed once (server/files.ts), and swept after the link expires.
    `create table if not exists ${schema}.file_upload_nonces (
  nonce text primary key,
  created_at timestamptz not null default now()
);`,
    `create index if not exists file_upload_nonces_by_time on ${schema}.file_upload_nonces (created_at);`,
    `alter table ${schema}.file_upload_nonces enable row level security;`,
    // Bytes written to R2 that metadata may not describe (see server/blobs.ts noteBlob).
    `create table if not exists ${schema}.file_blobs (
  object_key text primary key,
  file_id text not null,
  action text not null check (action in ('upload', 'delete')),
  workspace_id text,
  created_at timestamptz not null default now()
);`,
    `create index if not exists file_blobs_by_action_time on ${schema}.file_blobs (action, created_at);`,
    `alter table ${schema}.file_blobs enable row level security;`,
    // A browser write's result, kept for a day under the caller and the id the client gave it, so a
    // write resent after a lost response returns the first result instead of running again.
    `create table if not exists ${schema}.write_receipts (
  owner text not null,
  op_id text not null,
  path text not null,
  result jsonb not null,
  writes jsonb not null,
  created_at timestamptz not null default now(),
  primary key (owner, op_id)
);`,
    `create index if not exists write_receipts_by_time on ${schema}.write_receipts (created_at);`,
    `alter table ${schema}.write_receipts enable row level security;`,
    // Storage metadata by path (downloads, migration, sweep) and by workspace (the quota).
    `create index if not exists storage_by_path on ${DOCS} ((doc->>'path')) where tbl = '_storage';`,
    `create index if not exists storage_by_workspace on ${DOCS} ((doc->>'workspaceId')) where tbl = '_storage';`,
    `create table if not exists ${schema}.storage_ceiling_generation (
      singleton boolean primary key check (singleton),
      generation bigint not null
    );`,
    `alter table ${schema}.storage_ceiling_generation enable row level security;`,
    // A transaction can read its own release before rolling back. Never reuse that generation.
    `create sequence if not exists ${schema}.storage_ceiling_release_seq;`,
    `insert into ${schema}.storage_ceiling_generation values (true, 0) on conflict do nothing;`,
    `create or replace function ${schema}.release_ceiling_bytes() returns trigger language plpgsql as $release_ceiling$
      begin
        update ${schema}.storage_ceiling_generation set generation = nextval('${schema}.storage_ceiling_release_seq');
        return null;
      end
      $release_ceiling$;`,
    `create or replace trigger storage_ceiling_file_deleted after delete on ${DOCS}
      for each row when (old.tbl = '_storage') execute function ${schema}.release_ceiling_bytes();`,
    `create or replace trigger storage_ceiling_upload_expired after delete on ${schema}.file_uploads
      for each row when (old.storage_id is null) execute function ${schema}.release_ceiling_bytes();`,
    // The workspace is part of each indexed token. Keep the ASCII escapes and prefix matches
    // accepted by filesAccess.shows. A Convex ID has between 31 and 37 characters.
    `create or replace function ${schema}.revision_file_refs(doc jsonb) returns text[]
       language sql immutable strict parallel safe as $revision_files$
       with decoded as (
         select string_agg(case when part[1] ~ '^%[0-7][0-9A-Fa-f]$'
           then chr(greatest(1, get_byte(decode(substr(part[1], 2), 'hex'), 0)))
           else part[1] end, '' order by n) as body
         from regexp_matches(coalesce(doc->>'markdown', '') || coalesce((doc->'blocks')::text, ''),
           '(%[0-7][0-9A-Fa-f]|[^%]+|%)', 'g') with ordinality as piece(part, n)
       ), refs as (
         select substring(tail from '^[A-Za-z0-9_-]{1,37}') as id
         from decoded, regexp_split_to_table(body, 'atlas://file/|storageId=') with ordinality as ref(tail, n)
         where n > 1
       )
       select coalesce(array_agg(distinct (doc->>'workspaceId') || ':' || left(id, len)), array[]::text[])
       from refs, generate_series(31, length(id)) as len
       $revision_files$;`,
    `create index if not exists doc_revisions_file_refs on ${DOCS} using gin (${schema}.revision_file_refs(doc)) where tbl = 'docRevisions';`,
    // The scheduler (runtime.ts): due jobs, expired leases, and finished jobs to purge, each
    // without scanning every job.
    `create index if not exists scheduled_due on ${DOCS} (((doc->>'scheduledTime')::float8)) where tbl = '_scheduled_functions' and doc->'state'->>'kind' = 'pending';`,
    `create index if not exists scheduled_running on ${DOCS} (id) where tbl = '_scheduled_functions' and doc->'state'->>'kind' = 'inProgress';`,
    `create index if not exists scheduled_finished on ${DOCS} ((coalesce((doc->>'completedTime')::float8, (doc->>'scheduledTime')::float8))) where tbl = '_scheduled_functions' and doc->'state'->>'kind' in ('success', 'failed', 'canceled');`,
    // Calls to /api/rpc per caller in the current minute (server/rpcLimit.ts).
    `create table if not exists ${schema}.rpc_calls (
  caller text primary key,
  window_start double precision not null,
  calls integer not null
);`,
    `alter table ${schema}.rpc_calls enable row level security;`,
  ];
  for (const t of allTables()) {
    for (const i of t.indexes) {
      const cols = [...i.fields, '_creationTime', '_id'].flatMap((f) => indexKey(f, fieldExpr(f))).join(', ');
      out.push(`create index if not exists ${indexName('ib', t.key, i.name)} on ${DOCS} (${cols}) where tbl = ${quoteLit(t.key)};`);
      out.push(`drop index if exists ${schema}.${indexName('ix', t.key, i.name)};`);
    }
    for (const s of t.searchIndexes) {
      // `sx` indexes covered the whole field; `sy` ones match tsvExpr's bounded expression.
      out.push(`drop index if exists ${schema}.${indexName('sx', t.key, s.name)};`);
      out.push(`create index if not exists ${indexName('sy', t.key, s.name)} on ${DOCS} using gin (${tsvExpr(s.searchField)}) where tbl = ${quoteLit(t.key)};`);
    }
  }
  return out;
}

/** The whole schema in one script, for a new, empty schema (tests). A live database is migrated
 *  with migrate.ts instead, which builds indexes without blocking writes. */
export function ddl(schema = 'atlas'): string {
  return ddlStatements(schema).join('\n');
}

/** A Convex value as a jsonb literal parameter. */
export const jsonParam = (v: Value) => JSON.stringify(convexToJson(v));

export class Params {
  values: unknown[] = [];
  add(v: unknown): string {
    this.values.push(v);
    return `$${this.values.length}`;
  }
}

/** `field op value`, with Convex's ordering of undefined (below everything). */
export function compare(p: Params, path: string, op: '=' | '>' | '>=' | '<' | '<=', value: Value | undefined): string {
  const e = fieldExpr(path);
  const typed = (v: Value) => (path === '_creationTime' ? `${p.add(v)}::float8` : path === '_id' ? `${p.add(v)}::text` : `${p.add(jsonParam(v))}::text::jsonb`);
  if (path !== '_id' && path !== '_creationTime') {
    const key = (v: string) => `(${indexKey(path, v).join(', ')})`;
    return `${key(e)} ${op} ${key(value === undefined ? 'null::jsonb' : typed(value))}`;
  }
  if (value === undefined) {
    if (op === '=') return `${e} is null`;
    if (op === '>=' || op === '<=') return op === '>=' ? 'true' : `${e} is null`;
    if (op === '>') return `${e} is not null`;
    return 'false'; // nothing is below undefined
  }
  const [lhs] = indexKey(path, e);
  return `${lhs} ${op} ${typed(value)}`;
}

export type Order = 'asc' | 'desc';

export function orderBy(fields: string[], order: Order): string {
  return fields.flatMap((f) => indexKey(f, fieldExpr(f)).map((key) => `${key} ${order}`)).join(', ');
}

/** Rows strictly after (or, `inclusive`, at or after) `keys` in index order. */
export function after(p: Params, fields: string[], keys: (Value | undefined)[], order: Order, inclusive = false): string {
  const ors: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const parts: string[] = [];
    for (let j = 0; j < i; j++) parts.push(compare(p, fields[j], '=', keys[j]));
    const last = i === fields.length - 1;
    const op = order === 'asc' ? (last && inclusive ? '>=' : '>') : last && inclusive ? '<=' : '<';
    parts.push(compare(p, fields[i], op, keys[i]));
    ors.push(`(${parts.join(' and ')})`);
  }
  return `(${ors.join(' or ')})`;
}

/** Rows at or before `keys` in index order (the end of a page). */
export function upTo(p: Params, fields: string[], keys: (Value | undefined)[], order: Order): string {
  return `not ${after(p, fields, keys, order)}`;
}

/** A search string as a prefix-matching tsquery, or null if it has no words. */
export function tsQuery(text: string): string | null {
  const terms = (text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).slice(0, 16);
  if (!terms.length) return null;
  return terms.map((t) => `${t}:*`).join(' | ');
}

export type Row = { id: string; tbl: string; creation_time: number; doc: Record<string, unknown> };

export function tableKey(t: TableInfo) {
  return t.key;
}
