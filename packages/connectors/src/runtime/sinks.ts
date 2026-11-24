// Where connector output lands in KRNL OS: rows into the workspace's burn-tracker databases
// (`db_rows_add` keyed by "Sync key", so a replay updates instead of duplicating), alerts into
// #burn-alerts (`post`, each carrying a short reference to its key, looked for in the channel before
// it is posted, so a retry or a lost state.db never posts twice), health via `checkin`.
//
// krnl-serve's burn-tracker@v1 makes Expenses (title "Item") and Subscriptions (title "Service")
// only, with none of the columns connectors write. So the sinks square the schema with what is
// written: a column a connector writes that the database lacks is added (`db_property_add`, typed
// from its values), "Name" is the database's title property whatever it is called, and the
// Metered database is found (`db_list`) or made (`db_create`) beside the template's.

import { createHash } from 'node:crypto';
import type { Alert, Cell, Row, RowQuery } from '../sdk.js';
import { KrnlError, type KrnlClient } from './krnl-client.js';
import type { Logger } from './redact.js';
import type { StateStore } from './state.js';

export const SYNC_KEY = 'Sync key';
/** Columns people own. A connector never writes them, whatever it sends — by name in any case, or by property id. */
export const USER_OWNED = Object.freeze(['Decision', 'Owner', 'Hard cap']);
const normalize = (col: string) => col.trim().replace(/\s+/g, ' ').toLowerCase();
const OWNED = new Set(USER_OWNED.map(normalize));

export class AckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AckError';
  }
}

/** A db_rows_add acknowledgement for `sent` rows, or AckError. */
export function checkRowsAck(r: unknown, sent: number): { added: number; updated: number } {
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new AckError('db_rows_add did not acknowledge the rows');
  const o = r as Record<string, unknown>;
  const added = o.added;
  if (typeof added !== 'number' || !Number.isInteger(added) || added < 0 || added > sent) throw new AckError('db_rows_add acknowledged an impossible count');
  if (!Array.isArray(o.ids) || o.ids.length !== sent || !o.ids.every((id) => typeof id === 'string' && id.length > 0)) {
    throw new AckError(`db_rows_add acknowledged ${Array.isArray(o.ids) ? o.ids.length : 0} of ${sent} rows`);
  }
  // krnl-serve always says how many it updated; an acknowledgement without it is incomplete.
  const updated = o.updated;
  if (typeof updated !== 'number' || !Number.isInteger(updated) || updated < 0 || updated !== sent - added) throw new AckError('db_rows_add acknowledged an impossible count');
  return { added, updated };
}

/** A post acknowledgement: a message id (krnl-serve's), or `deduped: true` (older stand-ins). */
export function checkPostAck(r: unknown): { id: string | null; deduped: boolean } {
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new AckError('post did not acknowledge the alert');
  const o = r as Record<string, unknown>;
  const id = typeof o.id === 'string' && o.id.length > 0 ? o.id : null;
  if (o.deduped === true) return { id, deduped: true };
  if (!id) throw new AckError('post did not return a message id');
  return { id, deduped: false };
}
export const ROWS_PER_CALL = 500;

/** Two cell values as equal for a precondition: empty (undefined, null, '') is null; strings are trimmed. */
export function sameCell(a: unknown, b: unknown): boolean {
  const n = (v: unknown) => (v === undefined || v === null || (typeof v === 'string' && v.trim() === '') ? null : typeof v === 'string' ? v.trim() : v);
  return JSON.stringify(n(a)) === JSON.stringify(n(b));
}
const ROW_ID = /^[A-Za-z0-9_-]{1,128}$/;
const QUERY_PAGE = 200;
const QUERY_MAX = 10_000;

/** Target name (`expenses`, `metered`, `subscriptions`) → database id. */
export type Bindings = Record<string, string>;

export const BURN_TRACKER_TEMPLATE = 'burn-tracker@v1';
/** The databases burn-tracker@v1 makes, by target, with the names they are given. */
export const BURN_TRACKER_TARGETS: Record<string, string[]> = {
  expenses: ['expenses', 'ledger', 'expense ledger'],
  metered: ['metered', 'metered infra'],
  subscriptions: ['subscriptions', 'fixed subscriptions'],
};

export interface SinkOptions {
  owner?: string;
  project?: string;
  channel?: string;
  logger: Logger;
  /** Milliseconds now (for the schema cache). Defaults to Date.now. */
  now?: () => number;
  /** How long a target's schema is trusted before it is read again. Default 60s. */
  schemaTtlMs?: number;
}

export class SchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaError';
  }
}

/** What the sinks need of a db_schema answer. */
export interface TargetSchema {
  /** Property ids of the user-owned columns. */
  ownedIds: Set<string>;
  /** Every property by normalized name → its exact name. */
  names: Map<string, string>;
  /** The title property's name (krnl-serve reports types), or null. */
  title: string | null;
}

/** A db_schema answer as a TargetSchema, or SchemaError if it is not a usable schema. */
export function parseSchema(r: unknown): TargetSchema {
  const o = r && typeof r === 'object' && !Array.isArray(r) ? (r as Record<string, unknown>) : {};
  const nested = o.schema && typeof o.schema === 'object' ? (o.schema as Record<string, unknown>).properties : undefined;
  const props = Array.isArray(o.properties) ? o.properties : Array.isArray(nested) ? nested : null;
  if (!props || props.length === 0) throw new SchemaError('db_schema returned no properties');
  const out: TargetSchema = { ownedIds: new Set(), names: new Map(), title: null };
  for (const p of props) {
    const x = p as Record<string, unknown> | null;
    if (!x || typeof x !== 'object' || typeof x.id !== 'string' || !x.id || typeof x.name !== 'string') throw new SchemaError('db_schema returned a malformed property');
    if (OWNED.has(normalize(x.name))) out.ownedIds.add(x.id);
    if (!out.names.has(normalize(x.name))) out.names.set(normalize(x.name), x.name);
    if (x.type === 'title' && out.title === null) out.title = x.name;
  }
  return out;
}

/** The user-owned property ids in a db_schema answer, or SchemaError if it is not a usable schema. */
export function ownedPropertyIds(r: unknown): Set<string> {
  return parseSchema(r).ownedIds;
}

/** The property type a new column gets, from the values about to be written to it. */
export function columnType(values: readonly unknown[]): 'number' | 'checkbox' | 'date' | 'text' {
  const seen = values.filter((v) => v !== null && v !== undefined && v !== '');
  if (seen.length === 0) return 'text';
  if (seen.every((v) => typeof v === 'number')) return 'number';
  if (seen.every((v) => typeof v === 'boolean')) return 'checkbox';
  if (seen.every((v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v))) return 'date';
  return 'text';
}

/** The reference an alert's text carries: non-reversible, so the key itself never reaches chat. */
export const alertRef = (key: string): string => createHash('sha256').update(`krnl-alert\0${key}`, 'utf8').digest('hex').slice(0, 16);
const refTag = (key: string) => `\`alert ${alertRef(key)}\``;

/**
 * Alert text with every `@` defused (a word joiner after it), so a vendor, provider or row name can
 * never become a mention — which in KRNL OS would notify someone or start an agent's run.
 */
export const defuseMentions = (s: string): string => s.replace(/@/g, '@⁠');

const isCell = (v: unknown): v is Cell =>
  v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (Array.isArray(v) && v.every((x) => typeof x === 'string'));

function cellText(v: unknown): string {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    return String(o.name ?? o.value ?? o.start ?? JSON.stringify(o));
  }
  return String(v);
}

function matches(row: Row, filter: Record<string, unknown> | undefined): boolean {
  if (!filter) return true;
  return Object.entries(filter).every(([col, want]) => {
    const have = cellText(row[col]);
    return Array.isArray(want) ? want.some((w) => cellText(w) === have) : cellText(want) === have;
  });
}

/** The column `col` is written to: the schema's own spelling, the title for "Name", or null if it is not there. */
export function columnOf(schema: TargetSchema, col: string): string | null {
  const named = schema.names.get(normalize(col));
  if (named) return named;
  if (normalize(col) === 'name' && schema.title) return schema.title;
  return null;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : 'unknown error');
const isCode = (e: unknown, code: string, text?: RegExp) => e instanceof KrnlError && e.code === code && (!text || text.test(e.message));

export class KrnlSinks {
  private schemas = new Map<string, { schema: Promise<TargetSchema>; at: number }>();

  constructor(
    private readonly client: KrnlClient,
    private bindings: Bindings,
    private readonly state: StateStore,
    private readonly opts: SinkOptions,
  ) {}

  setBindings(b: Bindings): void {
    this.bindings = { ...b };
    this.schemas.clear();
  }

  /**
   * A target's schema. Fails closed: if it cannot be read or makes no sense, nothing is written.
   * Cached briefly (`schemaTtlMs`), so a column added or renamed later is protected within a
   * minute; any failed write drops the cache too.
   */
  private schemaFor(target: string, database: string, signal?: AbortSignal): Promise<TargetSchema> {
    const now = (this.opts.now ?? (() => performance.now()))();
    const hit = this.schemas.get(target);
    // Reject negative elapsed time too so a backward clock jump invalidates the cache instead of extending it.
    if (hit && now >= hit.at && now - hit.at < (this.opts.schemaTtlMs ?? 60_000)) return hit.schema;
    const schema = this.client.call('db_schema', { database }, signal).then(parseSchema);
    const entry = { schema, at: now };
    this.schemas.set(target, entry);
    schema.catch(() => {
      if (this.schemas.get(target) === entry) this.schemas.delete(target);
    });
    return schema;
  }

  private async writableSchema(target: string, database: string, signal?: AbortSignal): Promise<TargetSchema> {
    try {
      return await this.schemaFor(target, database, signal);
    } catch (e) {
      throw new SchemaError(`Refusing to write ${target}: its schema could not be read, so user-owned columns cannot be protected (${errText(e)})`);
    }
  }

  /**
   * Adds the columns a write needs that the database lacks (typed from the values), so krnl-serve —
   * which refuses an unknown property — takes the write. One that already exists (another writer
   * added it meanwhile) counts as added.
   */
  private async provision(target: string, database: string, schema: TargetSchema, wanted: Map<string, unknown[]>, signal?: AbortSignal): Promise<void> {
    for (const [col, values] of wanted) {
      if (columnOf(schema, col)) continue;
      const type = normalize(col) === normalize(SYNC_KEY) ? 'text' : columnType(values);
      try {
        await this.client.call('db_property_add', { database, property: { name: col, type } }, signal);
      } catch (e) {
        if (!isCode(e, 'bad_request', /duplicate/i) && !isCode(e, 'conflict')) {
          this.schemas.delete(target);
          throw new SchemaError(`Could not add the column "${col}" to ${target} (${errText(e)})`);
        }
      }
      schema.names.set(normalize(col), col);
      this.opts.logger.log('info', 'Added a column the connectors write', { target, column: col, type });
    }
  }

  databaseFor(target: string): string {
    const id = this.bindings[target];
    if (!id) throw new Error(`No database is bound to target "${target}"`);
    return id;
  }

  /** Rows (or edit values) with owned columns dropped, every column the schema needs added, and names in the schema's spelling. */
  private async shape(
    target: string,
    database: string,
    rows: ReadonlyArray<Record<string, unknown>>,
    skip: (col: string) => boolean,
    signal?: AbortSignal,
  ): Promise<Array<Record<string, Cell>>> {
    const schema = await this.writableSchema(target, database, signal);
    const kept = rows.map((r) => {
      const out: Array<[string, Cell]> = [];
      for (const [col, v] of Object.entries(r)) {
        if (skip(col)) continue;
        const exact = columnOf(schema, col);
        // By name in any case, by property id, or as the schema spells an owned column.
        if (OWNED.has(normalize(col)) || schema.ownedIds.has(col) || (exact !== null && OWNED.has(normalize(exact)))) {
          this.opts.logger.log('warn', 'Dropped a user-owned column a connector tried to write', { target, column: col });
          continue;
        }
        if (v === undefined) continue;
        if (!isCell(v)) throw new Error(`Column "${col}" holds a value that is not a cell`);
        out.push([col, v]);
      }
      return out;
    });
    const wanted = new Map<string, unknown[]>();
    for (const row of kept) for (const [col, v] of row) if (!columnOf(schema, col)) wanted.set(col, [...(wanted.get(col) ?? []), v]);
    if (wanted.size) await this.provision(target, database, schema, wanted, signal);
    return kept.map((row) => {
      const o: Record<string, Cell> = {};
      for (const [col, v] of row) o[columnOf(schema, col) ?? col] = v;
      return o;
    });
  }

  async upsert(target: string, rows: Array<{ key: string } & Record<string, unknown>>, signal?: AbortSignal): Promise<{ created: number; updated: number }> {
    const database = this.databaseFor(target);
    for (const r of rows) if (typeof r.key !== 'string' || r.key.length === 0 || r.key.length > 500) throw new Error('Every row needs a key');
    const shaped = await this.shape(
      target,
      database,
      rows.map((r) => {
        const { key, ...rest } = r;
        return { [SYNC_KEY]: key, ...rest };
      }),
      (col) => col === 'key' || (col !== SYNC_KEY && normalize(col) === normalize(SYNC_KEY)),
      signal,
    );
    const schema = await this.writableSchema(target, database, signal);
    const keyProperty = columnOf(schema, SYNC_KEY) ?? SYNC_KEY;
    let created = 0;
    let updated = 0;
    for (let i = 0; i < shaped.length; i += ROWS_PER_CALL) {
      const chunk = shaped.slice(i, i + ROWS_PER_CALL);
      let ack: { added: number; updated: number };
      try {
        const r = await this.client.call('db_rows_add', { database, rows: chunk, key_property: keyProperty }, signal);
        // Nothing counts as written — and no cursor moves — until the acknowledgement adds up.
        ack = checkRowsAck(r, chunk.length);
      } catch (e) {
        // The schema may have changed under us (a renamed or new column): read it again next time.
        this.schemas.delete(target);
        throw e;
      }
      created += ack.added;
      updated += ack.updated;
    }
    return { created, updated };
  }

  /**
   * Update-only writes by row id (`db_rows_update`, one row per call so each outcome is known): a
   * row that is gone answers not_found and is reported in `missing` — it is never recreated, and no
   * key is involved, so a rekeyed row is never duplicated. User-owned columns and the Sync key are
   * dropped; if the schema cannot be read, nothing is written. A row with `expect` is written only
   * if, read again just before, it still holds those values (else it is in `conflicts`).
   */
  async update(
    target: string,
    rows: Array<{ id: string; values: Record<string, unknown>; expect?: Record<string, unknown> }>,
    signal?: AbortSignal,
  ): Promise<{ updated: number; missing: string[]; conflicts: string[] }> {
    const database = this.databaseFor(target);
    for (const r of rows) if (typeof r.id !== 'string' || !ROW_ID.test(r.id)) throw new Error('Every update needs a row id');
    const values = await this.shape(
      target,
      database,
      rows.map((r) => r.values ?? {}),
      (col) => normalize(col) === normalize(SYNC_KEY) || col === 'key' || col === 'id',
      signal,
    );
    const shaped = rows.map((r, i) => ({ id: r.id, values: values[i]!, expect: r.expect && typeof r.expect === 'object' ? { ...r.expect } : undefined }));
    let updated = 0;
    const missing: string[] = [];
    const conflicts: string[] = [];
    // Preconditions: read the rows again right before writing (krnl-serve has no compare-and-set).
    let current: Map<string, Row> | null = null;
    if (shaped.some((r) => r.expect && Object.keys(r.values).length)) current = new Map((await this.query(target, {}, signal)).map((r) => [r.id, r]));
    for (const { expect, ...row } of shaped) {
      if (Object.keys(row.values).length === 0) continue;
      if (expect && current) {
        const now = current.get(row.id);
        if (!now) {
          missing.push(row.id);
          continue;
        }
        if (Object.entries(expect).some(([col, want]) => !sameCell(now[col], want))) {
          conflicts.push(row.id);
          continue;
        }
      }
      try {
        const r = await this.client.call<{ updated?: unknown }>('db_rows_update', { database, edits: [row] }, signal);
        if (!r || r.updated !== 1) throw new AckError('db_rows_update did not acknowledge the row');
        updated++;
      } catch (e) {
        if (isCode(e, 'not_found')) {
          missing.push(row.id);
          continue;
        }
        this.schemas.delete(target);
        throw e;
      }
    }
    return { updated, missing, conflicts };
  }

  /** Rows by property name, with `Name` standing for the title property when the database has no column of that name. */
  async query(target: string, q: RowQuery = {}, signal?: AbortSignal): Promise<Row[]> {
    const database = this.databaseFor(target);
    // A read needs no protection: without a schema, rows are only not aliased.
    const schema = await this.schemaFor(target, database, signal).catch(() => null);
    const alias = schema?.title && !schema.names.has('name') ? schema.title : null;
    const limit = Math.min(q.limit ?? QUERY_MAX, QUERY_MAX);
    const out: Row[] = [];
    let cursor: string | null | undefined = q.cursor ?? undefined;
    const singlePage = q.cursor != null;
    do {
      const args: Record<string, unknown> = { database, limit: QUERY_PAGE };
      if (cursor) args.cursor = cursor;
      const page = await this.client.call<{ rows?: Array<{ id: string; values?: Record<string, unknown> }>; cursor?: string | null }>('db_query', args, signal);
      for (const r of page?.rows ?? []) {
        const row: Row = { ...(r.values ?? {}), id: String(r.id) };
        if (alias && !('Name' in row)) row.Name = row[alias] ?? null;
        if (matches(row, q.filter)) out.push(row);
        if (out.length >= limit) return out;
      }
      cursor = page?.cursor ?? null;
    } while (cursor && !singlePage);
    return out;
  }

  /**
   * Posts an alert once. krnl-serve's `post` has no idempotency key, so: the local record first;
   * then the channel's latest messages, for this agent's message carrying the alert's reference
   * (a crash after posting, or a lost state.db); only then a post, never resent if its answer is
   * lost. A missing #burn-alerts is made in the project (`channel_add`); with no project it goes to
   * the workspace's #general.
   */
  async emitAlert(alert: Alert, at: Date, signal?: AbortSignal): Promise<{ created: boolean }> {
    if (!alert.key || alert.key.length > 200) throw new Error('An alert needs a key of at most 200 characters');
    if (this.state.alertPosted(alert.key)) return { created: false };
    const mark = alert.severity === 'critical' ? '🔴' : alert.severity === 'warn' ? '🟠' : '🔵';
    const channel = this.opts.channel ?? 'burn-alerts';
    const tag = refTag(alert.key);
    const prior = await this.findPosted(tag, signal);
    if (prior) {
      this.state.recordAlert(alert.key, prior, at);
      return { created: false };
    }
    const args: Record<string, unknown> = {
      channel,
      kind: 'status',
      text: `${mark} **${defuseMentions(alert.title)}**\n\n${defuseMentions(alert.body)}\n\n${tag}`,
    };
    if (this.opts.owner) args.to = this.opts.owner;
    if (this.opts.project) args.project = this.opts.project;
    let r: unknown;
    try {
      r = await this.client.call('post', args, signal, { idempotent: false });
    } catch (e) {
      if (!isCode(e, 'not_found', /no channel/i)) throw e;
      if (this.opts.project) {
        try {
          await this.client.call('channel_add', { project: this.opts.project, name: channel, topic: 'Burn alerts from the KRNL OS connectors' }, signal);
        } catch (ce) {
          if (!isCode(ce, 'conflict')) throw ce;
        }
      } else {
        this.opts.logger.log('warn', 'There is no alerts channel and no project to make it in: posting in #general', { channel });
        delete args.channel;
      }
      r = await this.client.call('post', args, signal, { idempotent: false });
    }
    const ack = checkPostAck(r);
    this.state.recordAlert(alert.key, ack.id, at);
    return { created: !ack.deduped };
  }

  /** The id of this agent's latest message carrying `tag`, among the newest messages where alerts go. */
  private async findPosted(tag: string, signal?: AbortSignal): Promise<string | null> {
    const args: Record<string, unknown> = { limit: 100 };
    if (this.opts.project) args.project = this.opts.project;
    const r = await this.client.call<unknown>('messages', args, signal);
    const list = Array.isArray(r) ? r : r && typeof r === 'object' && Array.isArray((r as { messages?: unknown }).messages) ? (r as { messages: unknown[] }).messages : [];
    for (const m of [...list].reverse()) {
      const o = m as Record<string, unknown> | null;
      if (!o || typeof o.text !== 'string' || !o.text.includes(tag)) continue;
      // krnl-serve names an agent as it was given, trimmed and cut to 60.
      if (typeof o.by === 'string' && o.by.trim() !== this.client.agent.trim().slice(0, 60).trim()) continue;
      return typeof o.id === 'string' && o.id ? o.id : '';
    }
    return null;
  }

  async checkin(doing: string, signal?: AbortSignal): Promise<void> {
    await this.client.call('checkin', { doing: doing.slice(0, 200) }, signal);
  }
}

/** The targets every binding must have: the databases burn-tracker@v1 makes. */
export const REQUIRED_TARGETS = Object.freeze(Object.keys(BURN_TRACKER_TARGETS));

/** The required targets missing (or not a non-blank database id) from `b`. */
export const missingTargets = (b: Bindings): string[] => REQUIRED_TARGETS.filter((t) => typeof b[t] !== 'string' || !b[t].trim());

/** The target a database named (or keyed, or ref'd as `db_burn_<target>`) `name` stands for, if any. */
export function targetOf(name: string): string | null {
  const k = name.toLowerCase().trim().replace(/^db_burn_/, '').replace(/\s+/g, ' ');
  for (const [target, names] of Object.entries(BURN_TRACKER_TARGETS)) if (k === target || names.includes(k)) return target;
  return null;
}

/** The name a database made for a target missing from the template gets. */
export const MADE_DATABASES: Record<string, string> = { expenses: 'Expenses', metered: 'Metered Infra', subscriptions: 'Fixed Subscriptions' };

/**
 * The database ids for each target: explicit ones from configuration, otherwise from installing
 * burn-tracker@v1 (idempotent: an installed template answers with the databases it already made).
 * A target the template does not make (Metered, today) is found by name in the same project
 * (`db_list`) or else made there (`db_create`) — found first, so a create whose answer was lost is
 * never made twice. Throws unless every required target is bound, so an incomplete binding is
 * never cached.
 */
export async function resolveBindings(
  client: KrnlClient,
  opts: { targets?: Bindings; template?: string; project?: string },
  signal?: AbortSignal,
): Promise<Bindings> {
  const wanted = Object.keys(BURN_TRACKER_TARGETS);
  const explicit: Bindings = {};
  for (const [k, v] of Object.entries(opts.targets ?? {})) {
    if (typeof v === 'string' && v.trim()) explicit[k] = v.trim();
  }
  if (wanted.every((t) => explicit[t])) return complete(explicit);
  const args: Record<string, unknown> = { template: opts.template ?? BURN_TRACKER_TEMPLATE };
  if (opts.project) args.project = opts.project;
  let r: { databases?: unknown };
  try {
    r = await client.call<{ databases?: unknown }>('template_install', args, signal);
  } catch (e) {
    // krnl-serve installs only into a project that exists.
    if (!opts.project || !isCode(e, 'not_found', /no project/i)) throw e;
    try {
      await client.call('project_add', { name: opts.project }, signal);
    } catch (pe) {
      if (!isCode(pe, 'conflict')) throw pe;
    }
    r = await client.call<{ databases?: unknown }>('template_install', args, signal);
  }
  const found: Bindings = {};
  const consider = (key: string, id: unknown) => {
    const target = targetOf(key);
    if (target && typeof id === 'string' && id.trim() && !found[target]) found[target] = id.trim();
  };
  const dbs = r?.databases;
  if (Array.isArray(dbs)) {
    for (const d of dbs as Array<Record<string, unknown>>) {
      const id = d?.id ?? d?.databaseId;
      for (const k of [d?.key, d?.ref, d?.name]) if (typeof k === 'string') consider(k, id);
    }
  } else if (dbs && typeof dbs === 'object') {
    for (const [k, v] of Object.entries(dbs)) consider(k, typeof v === 'string' ? v : (v as Record<string, unknown>)?.id);
  }
  const bound = { ...found, ...explicit };
  const lacking = missingTargets(bound);
  if (lacking.length) {
    const listArgs: Record<string, unknown> = opts.project ? { project: opts.project } : {};
    const listed = await client.call<unknown>('db_list', listArgs, signal);
    const rows = Array.isArray(listed) ? listed : listed && typeof listed === 'object' && Array.isArray((listed as { databases?: unknown }).databases) ? (listed as { databases: unknown[] }).databases : [];
    for (const d of rows as Array<Record<string, unknown>>) {
      const target = typeof d?.name === 'string' ? targetOf(d.name) : null;
      if (target && lacking.includes(target) && !bound[target] && typeof d.id === 'string' && d.id.trim()) bound[target] = d.id.trim();
    }
    for (const target of missingTargets(bound)) {
      const made = await client.call<{ id?: unknown }>(
        'db_create',
        { name: MADE_DATABASES[target], ...(opts.project ? { project: opts.project } : {}), properties: [{ name: 'Name', type: 'title' }, { name: SYNC_KEY, type: 'text' }] },
        signal,
      );
      if (typeof made?.id === 'string' && made.id.trim()) bound[target] = made.id.trim();
    }
  }
  return complete(bound);
}

function complete(b: Bindings): Bindings {
  const missing = missingTargets(b);
  if (missing.length) throw new Error(`The binding has no database for: ${missing.join(', ')} (check targets or the ${BURN_TRACKER_TEMPLATE} install)`);
  return b;
}
