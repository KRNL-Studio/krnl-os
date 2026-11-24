// Where connector output lands in KRNL OS: rows into the workspace's burn-tracker databases
// (`db_rows_add` keyed by "Sync key", so a replay updates instead of duplicating), alerts into
// #burn-alerts (`post` with a dedupe_key, so a retry never posts twice), health via `checkin`.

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

/** A post acknowledgement: a message id, or `deduped: true`. */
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

/** The user-owned property ids in a db_schema answer, or SchemaError if it is not a usable schema. */
export function ownedPropertyIds(r: unknown): Set<string> {
  const o = r && typeof r === 'object' && !Array.isArray(r) ? (r as Record<string, unknown>) : {};
  const nested = o.schema && typeof o.schema === 'object' ? (o.schema as Record<string, unknown>).properties : undefined;
  const props = Array.isArray(o.properties) ? o.properties : Array.isArray(nested) ? nested : null;
  if (!props || props.length === 0) throw new SchemaError('db_schema returned no properties');
  const ids = new Set<string>();
  for (const p of props) {
    const x = p as Record<string, unknown> | null;
    if (!x || typeof x !== 'object' || typeof x.id !== 'string' || !x.id || typeof x.name !== 'string') throw new SchemaError('db_schema returned a malformed property');
    if (OWNED.has(normalize(x.name))) ids.add(x.id);
  }
  return ids;
}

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

export class KrnlSinks {
  private ownedIds = new Map<string, { ids: Promise<Set<string>>; at: number }>();

  constructor(
    private readonly client: KrnlClient,
    private bindings: Bindings,
    private readonly state: StateStore,
    private readonly opts: SinkOptions,
  ) {}

  setBindings(b: Bindings): void {
    this.bindings = { ...b };
    this.ownedIds.clear();
  }

  /**
   * Property ids of the user-owned columns in a target's schema. Fails closed: if the schema cannot
   * be read or makes no sense, nothing is written. Cached briefly (`schemaTtlMs`), so a column added
   * or renamed later is protected within a minute; any failed write drops the cache too.
   */
  private protectedIds(target: string, database: string, signal?: AbortSignal): Promise<Set<string>> {
    const now = (this.opts.now ?? (() => performance.now()))();
    const hit = this.ownedIds.get(target);
    // Reject negative elapsed time too so a backward clock jump invalidates the cache instead of extending it.
    if (hit && now >= hit.at && now - hit.at < (this.opts.schemaTtlMs ?? 60_000)) return hit.ids;
    const ids = this.client.call('db_schema', { database }, signal).then(ownedPropertyIds);
    const entry = { ids, at: now };
    this.ownedIds.set(target, entry);
    ids.catch(() => {
      if (this.ownedIds.get(target) === entry) this.ownedIds.delete(target);
    });
    return ids;
  }

  databaseFor(target: string): string {
    const id = this.bindings[target];
    if (!id) throw new Error(`No database is bound to target "${target}"`);
    return id;
  }

  async upsert(target: string, rows: Array<{ key: string } & Record<string, unknown>>, signal?: AbortSignal): Promise<{ created: number; updated: number }> {
    const database = this.databaseFor(target);
    let ownedIds: Set<string>;
    try {
      ownedIds = await this.protectedIds(target, database, signal);
    } catch (e) {
      throw new SchemaError(`Refusing to write ${target}: its schema could not be read, so user-owned columns cannot be protected (${e instanceof Error ? e.message : 'unknown error'})`);
    }
    const shaped = rows.map((r) => {
      if (typeof r.key !== 'string' || r.key.length === 0 || r.key.length > 500) throw new Error('Every row needs a key');
      const out: Record<string, Cell> = { [SYNC_KEY]: r.key };
      for (const [col, v] of Object.entries(r)) {
        if (col === 'key' || normalize(col) === normalize(SYNC_KEY)) continue;
        if (OWNED.has(normalize(col)) || ownedIds.has(col)) {
          this.opts.logger.log('warn', 'Dropped a user-owned column a connector tried to write', { target, column: col });
          continue;
        }
        if (v === undefined) continue;
        if (!isCell(v)) throw new Error(`Column "${col}" holds a value that is not a cell`);
        out[col] = v;
      }
      return out;
    });
    let created = 0;
    let updated = 0;
    for (let i = 0; i < shaped.length; i += ROWS_PER_CALL) {
      const chunk = shaped.slice(i, i + ROWS_PER_CALL);
      let ack: { added: number; updated: number };
      try {
        const r = await this.client.call('db_rows_add', { database, rows: chunk, key_property: SYNC_KEY }, signal);
        // Nothing counts as written — and no cursor moves — until the acknowledgement adds up.
        ack = checkRowsAck(r, chunk.length);
      } catch (e) {
        // The schema may have changed under us (a renamed or new column): read it again next time.
        this.ownedIds.delete(target);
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
   * dropped; if the schema cannot be read, nothing is written.
   */
  async update(
    target: string,
    rows: Array<{ id: string; values: Record<string, unknown>; expect?: Record<string, unknown> }>,
    signal?: AbortSignal,
  ): Promise<{ updated: number; missing: string[]; conflicts: string[] }> {
    const database = this.databaseFor(target);
    let ownedIds: Set<string>;
    try {
      ownedIds = await this.protectedIds(target, database, signal);
    } catch (e) {
      throw new SchemaError(`Refusing to write ${target}: its schema could not be read, so user-owned columns cannot be protected (${e instanceof Error ? e.message : 'unknown error'})`);
    }
    const shaped = rows.map((r) => {
      if (typeof r.id !== 'string' || !ROW_ID.test(r.id)) throw new Error('Every update needs a row id');
      const values: Record<string, Cell> = {};
      for (const [col, v] of Object.entries(r.values ?? {})) {
        if (normalize(col) === normalize(SYNC_KEY) || col === 'key' || col === 'id') continue;
        if (OWNED.has(normalize(col)) || ownedIds.has(col)) {
          this.opts.logger.log('warn', 'Dropped a user-owned column a connector tried to write', { target, column: col });
          continue;
        }
        if (v === undefined) continue;
        if (!isCell(v)) throw new Error(`Column "${col}" holds a value that is not a cell`);
        values[col] = v;
      }
      const expect = r.expect && typeof r.expect === 'object' ? { ...r.expect } : undefined;
      return { id: r.id, values, expect };
    });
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
        if (e instanceof KrnlError && e.code === 'not_found') {
          missing.push(row.id);
          continue;
        }
        this.ownedIds.delete(target);
        throw e;
      }
    }
    return { updated, missing, conflicts };
  }

  async query(target: string, q: RowQuery = {}, signal?: AbortSignal): Promise<Row[]> {
    const database = this.databaseFor(target);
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
        if (matches(row, q.filter)) out.push(row);
        if (out.length >= limit) return out;
      }
      cursor = page?.cursor ?? null;
    } while (cursor && !singlePage);
    return out;
  }

  async emitAlert(alert: Alert, at: Date, signal?: AbortSignal): Promise<{ created: boolean }> {
    if (!alert.key || alert.key.length > 200) throw new Error('An alert needs a key of at most 200 characters');
    if (this.state.alertPosted(alert.key)) return { created: false };
    const mark = alert.severity === 'critical' ? '🔴' : alert.severity === 'warn' ? '🟠' : '🔵';
    const args: Record<string, unknown> = {
      channel: this.opts.channel ?? 'burn-alerts',
      kind: 'status',
      dedupe_key: alert.key,
      text: `${mark} **${alert.title}**\n\n${alert.body}`,
    };
    if (this.opts.owner) args.to = this.opts.owner;
    if (this.opts.project) args.project = this.opts.project;
    const ack = checkPostAck(await this.client.call('post', args, signal));
    this.state.recordAlert(alert.key, ack.id, at);
    return { created: !ack.deduped };
  }

  async checkin(doing: string, signal?: AbortSignal): Promise<void> {
    await this.client.call('checkin', { doing: doing.slice(0, 200) }, signal);
  }
}

/** The targets every binding must have: the databases burn-tracker@v1 makes. */
export const REQUIRED_TARGETS = Object.freeze(Object.keys(BURN_TRACKER_TARGETS));

/** The required targets missing (or not a non-blank database id) from `b`. */
export const missingTargets = (b: Bindings): string[] => REQUIRED_TARGETS.filter((t) => typeof b[t] !== 'string' || !b[t].trim());

/**
 * The database ids for each target: explicit ones from configuration, otherwise from installing
 * burn-tracker@v1 (idempotent: an installed template answers with the databases it already made).
 * Throws unless every required target is bound, so an incomplete binding is never cached.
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
  const r = await client.call<{ databases?: unknown }>('template_install', args, signal);
  const found: Bindings = {};
  const consider = (key: string, id: unknown) => {
    const k = key.toLowerCase().trim();
    if (typeof id !== 'string' || !id.trim()) return;
    for (const [target, names] of Object.entries(BURN_TRACKER_TARGETS)) {
      if (k === target || names.includes(k)) found[target] = id.trim();
    }
  };
  const dbs = r?.databases;
  if (Array.isArray(dbs)) {
    for (const d of dbs as Array<Record<string, unknown>>) consider(String(d.key ?? d.name ?? ''), d.id ?? d.databaseId);
  } else if (dbs && typeof dbs === 'object') {
    for (const [k, v] of Object.entries(dbs)) consider(k, typeof v === 'string' ? v : (v as Record<string, unknown>)?.id);
  }
  return complete({ ...found, ...explicit });
}

function complete(b: Bindings): Bindings {
  const missing = missingTargets(b);
  if (missing.length) throw new Error(`The binding has no database for: ${missing.join(', ')} (check targets or the ${BURN_TRACKER_TEMPLATE} install)`);
  return b;
}
