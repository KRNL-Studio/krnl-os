// Where connector output lands in KRNL OS: rows into the workspace's burn-tracker databases
// (`db_rows_add` keyed by "Sync key", so a replay updates instead of duplicating), alerts into
// #burn-alerts (`post` with a `dedupe_key`, which krnl-serve records with the message in one write,
// so a retry or a lost state.db never posts twice), health via `checkin`.
//
// krnl-serve's burn-tracker@v5 makes Expenses, Fixed Subscriptions and Metered Infra with every
// column the connectors write, so a fresh install binds and syncs with no schema changes. Targets are
// bound by template ref and columns by template property id, so renames are tolerated. A workspace
// a person has edited may lack some: a column a connector writes that the database lacks is added
// again (`db_property_add`, typed from its values), and a target database that is gone is found
// (`db_list`) or made (`db_create`). Updates carry `expect` (by property id), checked by krnl-serve.
// Writes name every column by its property id too, with `by_id: true` so krnl-serve never reads a key
// as a name: a rename between reading the schema and writing (another column now going by the name, or
// the deleted id, a connector writes) never redirects a value. An add that finds the column there
// already reads the schema again before anything is written. An update that leaves out a column it
// expects empty because the schema lacks it carries `schema_hash`, so a column added meanwhile refuses it.

import type { Alert, Cell, Row, RowQuery } from '../sdk.js';
import { KrnlError, type KrnlClient } from './krnl-client.js';
import type { Logger } from './redact.js';
import type { StateStore } from './state.js';

export const SYNC_KEY = 'Sync key';
/** Columns people own. A connector never writes them, whatever it sends — by name in any case, or by property id. */
export const USER_OWNED = Object.freeze(['Decision', 'Owner', 'Hard cap']);
const normalize = (col: string) => col.trim().replace(/\s+/g, ' ').toLowerCase();
const OWNED = new Set(USER_OWNED.map(normalize));
/**
 * A choice label as krnl-serve matches it (database_agent.rs `option_ref`: `js_trim` and lowercase):
 * trimmed at the ends, any case, its inner spacing kept — "In progress" is not "In  progress".
 */
const choiceKey = (s: string) => s.trim().toLowerCase();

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

/**
 * A keyed post's acknowledgement: `{ id, deduped: false }` for a new message, or `{ id, deduped: true }`
 * when the workspace posted under the key before (`id` is null if the caller cannot see that message).
 * An answer without `deduped` came from a krnl-serve that ignored the key: AckError.
 */
export function checkPostAck(r: unknown): { id: string | null; deduped: boolean } {
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new AckError('post did not acknowledge the alert');
  const o = r as Record<string, unknown>;
  const id = typeof o.id === 'string' && o.id.length > 0 ? o.id : null;
  if (o.deduped === true) return { id, deduped: true };
  if (!id) throw new AckError('post did not return a message id');
  if (o.deduped !== false) throw new AckError('post did not say whether the alert was deduplicated (krnl-serve too old for dedupe_key?)');
  return { id, deduped: false };
}
export const ROWS_PER_CALL = 500;

const ROW_ID = /^[A-Za-z0-9_-]{1,128}$/;
const QUERY_PAGE = 200;
const QUERY_MAX = 10_000;

/** Target name (`expenses`, `metered`, `subscriptions`) → database id. */
export type Bindings = Record<string, string>;

/**
 * By target, the template's property ids that an upgrade found as other properties of the database
 * (same name and type, e.g. a `Sync key` a person added to burn-tracker@v1), to the ids those have:
 * `template_install` answers with them (`adoptedProperties`), so a column found that way is still
 * found by id after a person renames it.
 */
export type AdoptedProperties = Record<string, Record<string, string>>;

/** The template the sidecar installs and binds: the one place its slug is named. */
export const BURN_TRACKER_TEMPLATE = 'burn-tracker@v5';
/** The databases the burn tracker makes, by target, with the names they may go by (a fallback: they are bound by `ref`). */
export const BURN_TRACKER_TARGETS: Record<string, string[]> = {
  expenses: ['expenses', 'ledger', 'expense ledger'],
  metered: ['metered', 'metered infra'],
  subscriptions: ['subscriptions', 'fixed subscriptions'],
};
/** The template's own ref for each target's database (`template_install` answers with it). */
export const TEMPLATE_REFS: Record<string, string> = { expenses: 'db_burn_expenses', metered: 'db_burn_metered', subscriptions: 'db_burn_subscriptions' };

/**
 * The template's stable property ids for the columns connectors write and read, by target and the
 * name connectors use. A column is found by its id first, so one a person renamed (or that an
 * upgrade from burn-tracker@v1 kept under its old name, `Item`, `Vendor`, `Service`, `Monthly
 * cost`) is still the same column; by name only when the database has no property with that id.
 */
export const TEMPLATE_PROPERTY_IDS: Record<string, Readonly<Record<string, string>>> = Object.freeze({
  expenses: Object.freeze({
    Name: 'p_item', Provider: 'p_vendor', Category: 'p_category', Date: 'p_date', Amount: 'p_amount', Recurring: 'p_recurring', 'Sync key': 'p_sync_key',
    Account: 'p_account', Product: 'p_product', Currency: 'p_currency', 'Amount (USD)': 'p_amount_usd', Source: 'p_source', Invoice: 'p_invoice',
  }),
  subscriptions: Object.freeze({
    Name: 's_service', Status: 's_status', Owner: 's_owner', 'Renews on': 's_renews', Amount: 's_cost', 'Sync key': 's_sync_key', Currency: 's_currency',
    Billing: 's_billing', 'Last charged': 's_last_charged', Decision: 's_decision', Notes: 's_notes',
  }),
  metered: Object.freeze({
    Name: 'm_name', 'Sync key': 'm_sync_key', Provider: 'm_provider', Account: 'm_account', Month: 'm_month', 'MTD spend': 'm_mtd', 'EOM projection': 'm_eom',
    'Provider cap': 'm_provider_cap', 'Hard cap': 'm_hard_cap', Currency: 'm_currency', Owner: 'm_owner', Decision: 'm_decision', 'Last synced': 'm_last_synced',
  }),
});

export interface SinkOptions {
  owner?: string;
  project?: string;
  channel?: string;
  logger: Logger;
  /** Milliseconds now (for the schema cache). Defaults to Date.now. */
  now?: () => number;
  /** How long a target's schema is trusted before it is read again. Default 60s. */
  schemaTtlMs?: number;
  /** Template property ids an upgrade adopted, by target (see `resolveInstall`). */
  adoptedProperties?: AdoptedProperties;
}

export class SchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaError';
  }
}

/** One property of a db_schema answer. */
export interface SchemaProperty {
  id: string;
  name: string;
  type: string;
  /**
   * A select's (or multi-select's) choices: `choiceKey` of the name → choice id, or null when
   * several choices have that key (ambiguous: never resolved here; the label goes to krnl-serve).
   */
  choices: Map<string, string | null>;
  /** Every choice's exact id, so a value that is already an option id is never rewritten to another option of that name. */
  optionIds: Set<string>;
}

/** What the sinks need of a db_schema answer. */
export interface TargetSchema {
  /** Property ids of the user-owned columns (by name, or by the template's id for one). */
  ownedIds: Set<string>;
  /** Every property by normalized name → its exact name. */
  names: Map<string, string>;
  /** The title property's name (krnl-serve reports types), or null. */
  title: string | null;
  /** Every property by id. */
  byId: Map<string, SchemaProperty>;
  /** The target it was read for (its template property ids apply), if any. */
  target?: string;
  /** Template property id → the database's own id for it, where an upgrade adopted one. */
  adopted?: Readonly<Record<string, string>>;
  /** db_schema's `schemaHash`: given back as `schema_hash`, krnl-serve refuses an update once the schema changed. */
  hash?: string;
}

/** The template property ids of user-owned columns. */
const OWNED_TEMPLATE_IDS = new Set(Object.values(TEMPLATE_PROPERTY_IDS).flatMap((cols) => Object.entries(cols).filter(([n]) => OWNED.has(normalize(n))).map(([, id]) => id)));

/**
 * A db_schema answer as a TargetSchema (for `target`'s database, if given, with the template
 * property ids an upgrade adopted there), or SchemaError if it is not a usable schema.
 */
export function parseSchema(r: unknown, target?: string, adopted?: Readonly<Record<string, string>>): TargetSchema {
  const o = r && typeof r === 'object' && !Array.isArray(r) ? (r as Record<string, unknown>) : {};
  const nested = o.schema && typeof o.schema === 'object' ? (o.schema as Record<string, unknown>).properties : undefined;
  const props = Array.isArray(o.properties) ? o.properties : Array.isArray(nested) ? nested : null;
  if (!props || props.length === 0) throw new SchemaError('db_schema returned no properties');
  const out: TargetSchema = {
    ownedIds: new Set(),
    names: new Map(),
    title: null,
    byId: new Map(),
    target,
    ...(adopted ? { adopted } : {}),
    ...(typeof o.schemaHash === 'string' && o.schemaHash ? { hash: o.schemaHash } : {}),
  };
  const templateIds = target ? new Set(Object.values(TEMPLATE_PROPERTY_IDS[target] ?? {})) : new Set<string>();
  // An owned template column the upgrade found under another id is owned by that id too.
  const ownedAdopted = new Set(Object.entries(adopted ?? {}).filter(([tid]) => templateIds.has(tid) && OWNED_TEMPLATE_IDS.has(tid)).map(([, id]) => id));
  for (const p of props) {
    const x = p as Record<string, unknown> | null;
    if (!x || typeof x !== 'object' || typeof x.id !== 'string' || !x.id || typeof x.name !== 'string') throw new SchemaError('db_schema returned a malformed property');
    if (OWNED.has(normalize(x.name)) || (templateIds.has(x.id) && OWNED_TEMPLATE_IDS.has(x.id)) || ownedAdopted.has(x.id)) out.ownedIds.add(x.id);
    if (!out.names.has(normalize(x.name))) out.names.set(normalize(x.name), x.name);
    if (x.type === 'title' && out.title === null) out.title = x.name;
    const choices = new Map<string, string | null>();
    const optionIds = new Set<string>();
    const rawOptions: Array<{ id: string; name: string }> = [];
    const settings = x.settings && typeof x.settings === 'object' ? (x.settings as Record<string, unknown>) : {};
    for (const c of Array.isArray(settings.options) ? settings.options : []) {
      const co = c as Record<string, unknown> | null;
      if (!co || typeof co.id !== 'string' || typeof co.name !== 'string') continue;
      optionIds.add(co.id);
      rawOptions.push({ id: co.id, name: co.name });
      const key = choiceKey(co.name);
      // A name two choices share is ambiguous: kept as null, never resolved to the first of them.
      choices.set(key, choices.has(key) ? null : co.id);
    }
    // If an option's ID equals another option's name (case-insensitively), krnl-serve rejects that ID as
    // ambiguous while accepting the option's own label — keep the label instead of rewriting it to the ID.
    for (const opt of rawOptions) {
      const idLower = opt.id.toLowerCase();
      if (rawOptions.some((other) => other !== opt && other.name.toLowerCase() === idLower)) {
        choices.set(choiceKey(opt.name), null);
      }
    }
    out.byId.set(x.id, { id: x.id, name: x.name, type: typeof x.type === 'string' ? x.type : 'text', choices, optionIds });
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

/** The template (or upgrade-adopted) property for a canonical column name `col`, if present in `schema`. */
function templatePropertyOf(schema: TargetSchema, col: string): SchemaProperty | null {
  const templateId = schema.target ? TEMPLATE_PROPERTY_IDS[schema.target]?.[col] : undefined;
  if (!templateId) return null;
  const adoptedId = schema.adopted?.[templateId];
  return (adoptedId ? schema.byId.get(adoptedId) : undefined) ?? schema.byId.get(templateId) ?? null;
}

/**
 * The property `col` stands for: the template's property of that id when the database has it
 * (whatever it is called now; or the property an upgrade adopted for it), else the one of that name
 * (any case), else the title for "Name".
 */
export function propertyOf(schema: TargetSchema, col: string): SchemaProperty | null {
  const byTemplate = templatePropertyOf(schema, col);
  if (byTemplate) return byTemplate;
  const named = schema.names.get(normalize(col)) ?? (normalize(col) === 'name' ? schema.title : null);
  if (!named) return null;
  for (const prop of schema.byId.values()) if (prop.name === named) return prop;
  return null;
}

/**
 * The key `col` is sent under: its property's id when the schema has one (so a rename since the
 * schema was read can never send the value to another column), else its name, or null.
 */
export function keyOf(schema: TargetSchema, col: string): string | null {
  return propertyOf(schema, col)?.id ?? columnOf(schema, col);
}

/** The column `col` is written to, as the schema spells it now, or null if it is not there. */
export function columnOf(schema: TargetSchema, col: string): string | null {
  const prop = propertyOf(schema, col);
  if (prop) return prop.name;
  // A schema built by hand (tests) may list names only.
  return schema.names.get(normalize(col)) ?? (normalize(col) === 'name' ? schema.title : null);
}

const errText = (e: unknown) => (e instanceof Error ? e.message : 'unknown error');
/** A db_rows_update not_found about a property or the database, not the row. */
const NOT_A_ROW = /\bno (such )?(property|database)\b/i;
const isCode = (e: unknown, code: string, text?: RegExp) => e instanceof KrnlError && e.code === code && (!text || text.test(e.message));

/**
 * An update's `expect` as krnl-serve takes it: by property id, a select's (or multi-select's) choice
 * by its id. A column the database lacks is empty: expecting it empty is dropped (it holds), and
 * expecting a value there returns null (it cannot hold: a conflict, nothing sent).
 */
export function expectByIds(schema: TargetSchema, expect: Record<string, unknown>): Record<string, unknown> | null {
  return expectOf(schema, expect)?.expect ?? null;
}

/**
 * `expectByIds`, saying too whether a column expected empty was left out because the schema lacks it
 * (`absent`): that holds only while the schema is as read, so the update must carry `schema_hash`.
 */
export function expectOf(schema: TargetSchema, expect: Record<string, unknown>): { expect: Record<string, unknown>; absent: boolean } | null {
  const out: Record<string, unknown> = {};
  let absent = false;
  const empty = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
  for (const [col, v] of Object.entries(expect)) {
    // Canonical template columns resolve to their template/adopted id first (matching `query`), even if
    // another property happens to use the column's name as its id; raw property ids still win over display names.
    const prop = templatePropertyOf(schema, col) ?? schema.byId.get(col) ?? propertyOf(schema, col);
    if (!prop) {
      if (!empty(v)) return null;
      absent = true;
      continue;
    }
    // A value that is already an option id stays untouched (so krnl-serve can also reject id-vs-name
    // ambiguity), and a label two choices share stays a label for krnl-serve to resolve or refuse.
    const choice = (x: unknown) =>
      typeof x === 'string' ? (prop.optionIds.has(x) || prop.optionIds.has(x.trim()) ? x : (prop.choices.get(choiceKey(x)) ?? x)) : x;
    out[prop.id] = empty(v) ? null : prop.type === 'select' || prop.type === 'status' ? choice(v) : prop.type === 'multi_select' && Array.isArray(v) ? v.map(choice) : v;
  }
  return { expect: out, absent };
}

export class KrnlSinks {
  private schemas = new Map<string, { schema: Promise<TargetSchema>; at: number }>();

  constructor(
    private readonly client: KrnlClient,
    private bindings: Bindings,
    private readonly state: StateStore,
    private opts: SinkOptions,
  ) {
    this.opts = { ...opts };
  }

  /** New bindings (and, from `resolveInstall`, the property ids an upgrade adopted for them). */
  setBindings(b: Bindings, adoptedProperties?: AdoptedProperties): void {
    this.bindings = { ...b };
    if (adoptedProperties) this.opts.adoptedProperties = adoptedProperties;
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
    const schema = this.client.call('db_schema', { database }, signal).then((r) => parseSchema(r, target, this.opts.adoptedProperties?.[target]));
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
   * which refuses an unknown property — takes the write. Answers whether the schema must be read
   * again: a column that already exists (another writer added it, or a person renamed another column
   * to its name — maybe a user-owned one) or an answer without the new property's id says the cached
   * schema is stale, and nothing may be written by it.
   */
  private async provision(target: string, database: string, schema: TargetSchema, wanted: Map<string, unknown[]>, signal?: AbortSignal): Promise<boolean> {
    let stale = false;
    for (const [col, values] of wanted) {
      if (propertyOf(schema, col)) continue;
      const type = normalize(col) === normalize(SYNC_KEY) ? 'text' : columnType(values);
      let made: unknown = null;
      try {
        made = await this.client.call('db_property_add', { database, property: { name: col, type } }, signal);
      } catch (e) {
        if (!isCode(e, 'bad_request', /duplicate/i) && !isCode(e, 'conflict')) {
          this.schemas.delete(target);
          throw new SchemaError(`Could not add the column "${col}" to ${target} (${errText(e)})`);
        }
        stale = true;
        continue;
      }
      // krnl-serve answers with the property it made ({ id, name, type }): written by that id.
      const m = made && typeof made === 'object' ? (made as Record<string, unknown>) : null;
      if (m && typeof m.id === 'string' && m.id && typeof m.name === 'string') {
        schema.byId.set(m.id, { id: m.id, name: m.name, type: typeof m.type === 'string' ? m.type : type, choices: new Map(), optionIds: new Set() });
        schema.names.set(normalize(m.name), m.name);
        // A schema changed by us is no longer the one read: an update must not vouch for it.
        delete schema.hash;
      } else {
        stale = true;
      }
      this.opts.logger.log('info', 'Added a column the connectors write', { target, column: col, type });
    }
    if (stale) this.schemas.delete(target);
    return stale;
  }

  databaseFor(target: string): string {
    const id = this.bindings[target];
    if (!id) throw new Error(`No database is bound to target "${target}"`);
    return id;
  }

  /**
   * Rows (or edit values) with owned columns dropped, every column the schema needs added, and each
   * keyed by its property id, with the schema they were shaped by. Every key is an id (sent with
   * `by_id: true`, so krnl-serve never resolves one as a name). A column whose add found it there
   * already is shaped again on a schema read afresh — owned columns dropped by what it says now — at
   * most once; one still without an id then fails the write (SchemaError).
   */
  private async shape(
    target: string,
    database: string,
    rows: ReadonlyArray<Record<string, unknown>>,
    skip: (col: string) => boolean,
    signal?: AbortSignal,
  ): Promise<{ rows: Array<Record<string, Cell>>; schema: TargetSchema }> {
    for (let attempt = 0; ; attempt++) {
      const schema = await this.writableSchema(target, database, signal);
      const kept = this.ownedDropped(target, schema, rows, skip);
      const wanted = new Map<string, unknown[]>();
      for (const row of kept) for (const [col, v] of row) if (!propertyOf(schema, col)) wanted.set(col, [...(wanted.get(col) ?? []), v]);
      if (wanted.size && (await this.provision(target, database, schema, wanted, signal))) {
        if (attempt === 0) continue;
        throw new SchemaError(`Refusing to write ${target}: its schema kept changing while columns were added`);
      }
      const out = kept.map((row) => {
        const o: Record<string, Cell> = {};
        for (const [col, v] of row) {
          const id = propertyOf(schema, col)?.id;
          if (!id) {
            this.schemas.delete(target);
            throw new SchemaError(`Refusing to write ${target}: the column "${col}" has no property id`);
          }
          o[id] = v;
        }
        return o;
      });
      return { rows: out, schema };
    }
  }

  /** Rows with every user-owned column dropped (logged), by what `schema` says of each. */
  private ownedDropped(target: string, schema: TargetSchema, rows: ReadonlyArray<Record<string, unknown>>, skip: (col: string) => boolean): Array<Array<[string, Cell]>> {
    return rows.map((r) => {
      const out: Array<[string, Cell]> = [];
      for (const [col, v] of Object.entries(r)) {
        if (skip(col)) continue;
        const prop = propertyOf(schema, col);
        const exact = prop?.name ?? columnOf(schema, col);
        // By name in any case, by property id (given, or the one it resolves to), or as the schema spells an owned column.
        if (OWNED.has(normalize(col)) || schema.ownedIds.has(col) || (prop !== null && schema.ownedIds.has(prop.id)) || (exact !== null && OWNED.has(normalize(exact)))) {
          this.opts.logger.log('warn', 'Dropped a user-owned column a connector tried to write', { target, column: col });
          continue;
        }
        if (v === undefined) continue;
        if (!isCell(v)) throw new Error(`Column "${col}" holds a value that is not a cell`);
        out.push([col, v]);
      }
      return out;
    });
  }

  async upsert(target: string, rows: Array<{ key: string } & Record<string, unknown>>, signal?: AbortSignal): Promise<{ created: number; updated: number }> {
    const database = this.databaseFor(target);
    for (const r of rows) if (typeof r.key !== 'string' || r.key.length === 0 || r.key.length > 500) throw new Error('Every row needs a key');
    const { rows: shaped, schema } = await this.shape(
      target,
      database,
      rows.map((r) => {
        const { key, ...rest } = r;
        return { [SYNC_KEY]: key, ...rest };
      }),
      (col) => col === 'key' || (col !== SYNC_KEY && normalize(col) === normalize(SYNC_KEY)),
      signal,
    );
    const keyProperty = propertyOf(schema, SYNC_KEY)?.id;
    if (!keyProperty) throw new SchemaError(`Refusing to write ${target}: it has no ${SYNC_KEY} property`);
    let created = 0;
    let updated = 0;
    for (let i = 0; i < shaped.length; i += ROWS_PER_CALL) {
      const chunk = shaped.slice(i, i + ROWS_PER_CALL);
      let ack: { added: number; updated: number };
      try {
        // By id only: a property renamed to a key's id meanwhile is never written in its place.
        const r = await this.client.call('db_rows_add', { database, rows: chunk, key_property: keyProperty, by_id: true }, signal);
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
   * dropped; if the schema cannot be read, nothing is written.
   *
   * A row's `expect` goes to krnl-serve with the edit, by property id (a template column by the
   * template's id, whatever it is called now) and with a choice's id for a select, and krnl-serve
   * checks it in the same write. A row that no longer holds those values answers `conflict`: nothing
   * is written and the row is in `conflicts`, for the caller to read again and decide. A column the
   * database does not have is empty, so expecting it empty holds and expecting a value is a conflict
   * at once. An `expect` krnl-serve refuses (`bad_request` or `forbidden`: a property it cannot
   * compare, hidden or computed) is a bug, not a race: it is logged as an error, nothing is written
   * or retried, and the row is in `refused`.
   */
  async update(
    target: string,
    rows: Array<{ id: string; values: Record<string, unknown>; expect?: Record<string, unknown> }>,
    signal?: AbortSignal,
  ): Promise<{ updated: number; missing: string[]; conflicts: string[]; refused: string[] }> {
    const database = this.databaseFor(target);
    for (const r of rows) if (typeof r.id !== 'string' || !ROW_ID.test(r.id)) throw new Error('Every update needs a row id');
    const { rows: values, schema } = await this.shape(
      target,
      database,
      rows.map((r) => r.values ?? {}),
      (col) => normalize(col) === normalize(SYNC_KEY) || col === 'key' || col === 'id',
      signal,
    );
    let updated = 0;
    const missing: string[] = [];
    const conflicts: string[] = [];
    const refused: string[] = [];
    for (const [i, r] of rows.entries()) {
      const edit: Record<string, unknown> = { id: r.id, values: values[i]! };
      if (Object.keys(edit.values as object).length === 0) continue;
      const args: Record<string, unknown> = { database, edits: [edit], by_id: true };
      if (r.expect && typeof r.expect === 'object') {
        const expected = expectOf(schema, r.expect);
        if (expected === null) {
          conflicts.push(r.id);
          continue;
        }
        if (Object.keys(expected.expect).length) edit.expect = expected.expect;
        // A column expected empty because the schema lacks it holds only while the schema is as read:
        // krnl-serve checks that in the same write (`schema_hash`), so one added meanwhile — and set,
        // say, to Cancel — refuses the update. Without the hash it cannot be checked: a conflict.
        if (expected.absent) {
          if (!schema.hash) {
            this.schemas.delete(target);
            conflicts.push(r.id);
            continue;
          }
          args.schema_hash = schema.hash;
        }
      }
      const guarded = edit.expect !== undefined || args.schema_hash !== undefined;
      try {
        const res = await this.client.call<{ updated?: unknown }>('db_rows_update', args, signal);
        if (!res || res.updated !== 1) throw new AckError('db_rows_update did not acknowledge the row');
        updated++;
      } catch (e) {
        // Only a row that is gone is missing. A property (renamed away or removed) or the database
        // not found is the schema changing under us: read it again, and fail the write.
        if (isCode(e, 'not_found') && !NOT_A_ROW.test((e as KrnlError).message)) {
          missing.push(r.id);
          continue;
        }
        if (guarded && isCode(e, 'conflict')) {
          // The row, or the schema, changed: the caller reads again, by a schema read afresh.
          this.schemas.delete(target);
          conflicts.push(r.id);
          continue;
        }
        this.schemas.delete(target);
        if (edit.expect && (isCode(e, 'bad_request') || isCode(e, 'forbidden'))) {
          this.opts.logger.log('error', 'krnl-serve refused an update precondition: a bug in what the sidecar expects, not a change to the row', {
            target,
            code: (e as KrnlError).code,
            error: errText(e),
            properties: Object.keys(edit.expect as object),
          });
          refused.push(r.id);
          continue;
        }
        throw e;
      }
    }
    return { updated, missing, conflicts, refused };
  }

  /** Rows by property name, with `Name` standing for the title property when the database has no column of that name. */
  async query(target: string, q: RowQuery = {}, signal?: AbortSignal): Promise<Row[]> {
    const database = this.databaseFor(target);
    // A read needs no protection: without a schema, rows are only not aliased.
    const schema = await this.schemaFor(target, database, signal).catch(() => null);
    // Each column connectors read, under the name they use, from the property it resolves to (a
    // renamed template column by its id, the title for Name).
    const aliases: Array<[string, string]> = [];
    if (schema) {
      for (const col of new Set(['Name', ...Object.keys(TEMPLATE_PROPERTY_IDS[target] ?? {})])) {
        const prop = propertyOf(schema, col);
        if (prop && prop.name !== col) aliases.push([col, prop.name]);
      }
    }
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
        for (const [col, from] of aliases) row[col] = (r.values ?? {})[from] ?? null;
        if (matches(row, q.filter)) out.push(row);
        if (out.length >= limit) return out;
      }
      cursor = page?.cursor ?? null;
    } while (cursor && !singlePage);
    return out;
  }

  /**
   * Posts an alert once. The local record first; then `post` with the alert's key as `dedupe_key`,
   * which krnl-serve records with the message in the same write and answers `deduped: true` for ever
   * after (a crash after posting, a lost answer, a lost state.db, another sidecar). So a resend is
   * never blind: whatever landed before, at most one message exists per key. A missing #burn-alerts
   * is made in the project (`channel_add`); with no project it goes to the workspace's #general.
   */
  async emitAlert(alert: Alert, at: Date, signal?: AbortSignal): Promise<{ created: boolean }> {
    if (typeof alert.key !== 'string' || !alert.key.trim() || alert.key.length > 200) throw new Error('An alert needs a key of 1 to 200 characters');
    if (this.state.alertPosted(alert.key)) return { created: false };
    const mark = alert.severity === 'critical' ? '🔴' : alert.severity === 'warn' ? '🟠' : '🔵';
    const channel = this.opts.channel ?? 'burn-alerts';
    const args: Record<string, unknown> = {
      channel,
      kind: 'status',
      text: `${mark} **${defuseMentions(alert.title)}**\n\n${defuseMentions(alert.body)}`,
      dedupe_key: alert.key,
    };
    if (this.opts.owner) args.to = this.opts.owner;
    if (this.opts.project) args.project = this.opts.project;
    // Keyed, so krnl-serve deduplicates a resend: a 5xx or a dropped connection may be retried.
    const send = () => this.client.call('post', args, signal, { idempotent: true });
    let r: unknown;
    try {
      r = await send();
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
      r = await send();
    }
    let ack: { id: string | null; deduped: boolean };
    try {
      ack = checkPostAck(r);
    } catch (e) {
      // A message id without `deduped`: posted by a krnl-serve that ignored the key. It landed, so
      // it is recorded (never posted again from here), and the run fails so the mismatch is seen.
      const id = r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string' ? (r as { id: string }).id : null;
      if (id) this.state.recordAlert(alert.key, id, at);
      throw e;
    }
    this.state.recordAlert(alert.key, ack.id, at);
    return { created: !ack.deduped };
  }

  async checkin(doing: string, signal?: AbortSignal): Promise<void> {
    await this.client.call('checkin', { doing: doing.slice(0, 200) }, signal);
  }
}

/** The targets every binding must have: the databases the burn tracker makes. */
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
 * BURN_TRACKER_TEMPLATE (idempotent: an installed template answers with the databases it already
 * made, and over burn-tracker@v1 to v4 it upgrades that workspace in place), bound by each database's
 * template `ref`. A fresh install binds every target this way, with no schema change. A target the
 * answer lacks (a database a person deleted) is found by name in the same project (`db_list`) or
 * else made there (`db_create`) — found first, so a create whose answer was lost is never made
 * twice. An install that is no longer whole (krnl-serve's `conflict`: a database it made was deleted
 * or moved out of reach) binds what survives as its pages tell it (`ui_page_list`: by ref, renamed or
 * not, with what an upgrade adopted), and only the rest by `db_list` or `db_create`. Throws unless every
 * required target is bound, so an incomplete binding is never cached.
 */
export async function resolveBindings(
  client: KrnlClient,
  opts: { targets?: Bindings; template?: string; project?: string },
  signal?: AbortSignal,
): Promise<Bindings> {
  return (await resolveInstall(client, opts, signal)).bindings;
}

/**
 * krnl-serve's answer to reinstalling a template one of whose databases (or pages) is gone
 * (ui_templates.rs: "The install of {id} at {slug} is no longer whole: …", after the client's
 * "template_install: "). Anchored, so an upgrade's
 * refusal that merely names a database called "No Longer Whole" is never taken for it.
 */
const NOT_WHOLE = /^(?:template_install: )?The install of (\S+) at (\S+) is no longer whole:/;
const INSTALL_ID_TAG = /\(install ([^\s)]+)\)\s*$/;

type InstallPage = {
  _id?: unknown;
  slug?: unknown;
  archived?: unknown;
  projectId?: unknown;
  template?: { id?: unknown; source?: unknown; installKey?: unknown; installId?: unknown; pages?: unknown; databases?: unknown };
};

function pageInstallId(p: InstallPage | undefined): string | null {
  if (typeof p?.template?.installId === 'string' && p.template.installId.trim()) return p.template.installId.trim();
  if (Array.isArray(p?.template?.pages) && typeof p.template.pages[0] === 'string' && p.template.pages[0].trim()) {
    return p.template.pages[0].trim();
  }
  return typeof p?._id === 'string' && p._id.trim() ? p._id.trim() : null;
}

/** Lists visible pages in the project (including archived template installs; optionally filtered by `install_key` via index with no 500-page cap). */
async function listInstallPages(client: KrnlClient, project: string | undefined, signal?: AbortSignal, installKey?: string): Promise<InstallPage[]> {
  let listed: unknown;
  try {
    listed = await client.call<unknown>(
      'ui_page_list',
      { ...(project ? { project } : {}), include_archived: true, ...(installKey ? { install_key: installKey } : {}) },
      signal,
    );
  } catch (e) {
    // Only fall back to name lookup when this krnl-serve does not support ui_page_list; never swallow
    // rate-limit (429), auth, or transient failures, which would risk creating duplicate databases.
    if (isCode(e, 'not_found') || isCode(e, 'bad_request', /unknown action/i)) return [];
    throw e;
  }
  const pages = Array.isArray(listed) ? listed : listed && typeof listed === 'object' && Array.isArray((listed as { pages?: unknown }).pages) ? (listed as { pages: unknown[] }).pages : [];
  return pages as InstallPage[];
}

/** Every database ID referenced by any template install's page (live or archived). */
function templateOwnedIds(pages: readonly InstallPage[]): Set<string> {
  const owned = new Set<string>();
  for (const p of pages) {
    if (!p || typeof p !== 'object' || !p.template || !Array.isArray(p.template.databases)) continue;
    for (const d of p.template.databases as Array<Record<string, unknown>>) {
      const id = d?.id ?? d?.databaseId;
      if (typeof id === 'string' && id.trim()) owned.add(id.trim());
    }
  }
  return owned;
}

/**
 * What survives of an install that is no longer whole, as krnl-serve tells it on the install's pages
 * (`ui_page_list`: each page's `template`, with every database it made that is still there, by ref,
 * as it is called now, with what an upgrade adopted). Matches by the immutable `template.installKey`
 * (falling back to `slug` only when a minimal stand-in omits `installKey`) and `template.id` named by
 * the conflict, so renaming the page slug never loses survivors and a separate copy is never chosen.
 * Also returns every database ID owned by any template install (live or archived) so the `db_list`
 * fallback never binds a database belonging to a separate copy.
 */
async function survivorsOf(
  client: KrnlClient,
  wantedId: string,
  wantedKey: string,
  project: string | undefined,
  signal?: AbortSignal,
  conflictInstallId?: string | null,
): Promise<{ databases: unknown[]; templateDbIds: Set<string>; installId: string | null }> {
  // Query directly by `install_key` via krnl-serve's `by_workspaceId_and_installKey` index so even
  // past 500 newer pages, this install's surviving databases AND `adoptedProperties` are always recovered.
  const pages = await listInstallPages(client, project, signal, wantedKey);
  const match = (p: InstallPage): boolean => {
    if (!p || typeof p !== 'object' || (!project && p.projectId)) return false;
    const t = p.template;
    if (!t || t.id !== wantedId || !Array.isArray(t.databases)) return false;
    // Never recover a custom install's page when recovering a built-in template install.
    if (typeof t.source === 'string' && t.source !== 'builtin') return false;
    // When krnl-serve names the exact incomplete install (`(install <id>)`), bind ONLY that install
    // even if another built-in install shares the same `installKey` and appears first in `ui_page_list`.
    if (conflictInstallId && pageInstallId(p) !== conflictInstallId) return false;
    // Prefer immutable installKey; only fall back to editable slug when installKey is absent.
    return typeof t.installKey === 'string' ? t.installKey === wantedKey : p.slug === wantedKey;
  };
  const matches = pages.filter(match);
  const exact = matches.find((p) => !p.archived) ?? matches[0];
  const installId = conflictInstallId ?? pageInstallId(exact);
  return { databases: exact ? (exact.template!.databases as unknown[]) : [], templateDbIds: templateOwnedIds(pages), installId };
}

/**
 * `resolveBindings`, with the template property ids the install's upgrade adopted for each bound
 * target (`template_install`'s `adoptedProperties`), for `KrnlSinks` to find those columns by.
 */
export async function resolveInstall(
  client: KrnlClient,
  opts: { targets?: Bindings; template?: string; project?: string },
  signal?: AbortSignal,
): Promise<{ bindings: Bindings; adoptedProperties: AdoptedProperties }> {
  const wanted = Object.keys(BURN_TRACKER_TARGETS);
  const explicit: Bindings = {};
  for (const [k, v] of Object.entries(opts.targets ?? {})) {
    if (typeof v === 'string' && v.trim()) explicit[k] = v.trim();
  }
  if (wanted.every((t) => explicit[t])) return { bindings: complete(explicit), adoptedProperties: {} };
  const args: Record<string, unknown> = { template: opts.template ?? BURN_TRACKER_TEMPLATE };
  if (opts.project) args.project = opts.project;
  let templateDbIds: Set<string> | null = null;
  let wantedKey: string | null = null;
  let conflictInstallId: string | null = null;
  let wantedInstallId: string | null = null;
  const install = async (): Promise<{ databases?: unknown }> => {
    try {
      return await client.call<{ databases?: unknown }>('template_install', args, signal);
    } catch (e) {
      // Not whole (something it made is gone): what survives is bound as the install's pages tell it
      // (by ref, whatever it is called now, with what an upgrade adopted); only what is gone is found
      // by name or made. Any other conflict (an upgrade krnl-serve refused, a name taken) is not swallowed.
      const notWhole = e instanceof KrnlError && e.code === 'conflict' ? NOT_WHOLE.exec(e.message) : null;
      if (notWhole) {
        wantedKey = notWhole[2]!;
        conflictInstallId = INSTALL_ID_TAG.exec((e as KrnlError).message)?.[1] ?? null;
        const recovered = await survivorsOf(client, notWhole[1]!, wantedKey, opts.project, signal, conflictInstallId);
        templateDbIds = recovered.templateDbIds;
        wantedInstallId = conflictInstallId ?? recovered.installId;
        return { databases: recovered.databases };
      }
      throw e;
    }
  };
  let r: { databases?: unknown };
  try {
    r = await install();
  } catch (e) {
    // krnl-serve installs only into a project that exists.
    if (!opts.project || !isCode(e, 'not_found', /no project/i)) throw e;
    try {
      await client.call('project_add', { name: opts.project }, signal);
    } catch (pe) {
      if (!isCode(pe, 'conflict')) throw pe;
    }
    r = await install();
  }
  // By the template's ref first: a database a person renamed is still the template's. By name
  // only for an answer without refs.
  const found: Bindings = {};
  const dbs = r?.databases;
  const listed: Array<{ id: unknown; keys: unknown[]; adopted?: unknown }> = Array.isArray(dbs)
    ? (dbs as Array<Record<string, unknown>>).map((d) => ({ id: d?.id ?? d?.databaseId, keys: [d?.ref, d?.key, d?.name], adopted: d?.adoptedProperties }))
    : dbs && typeof dbs === 'object'
      ? Object.entries(dbs).map(([k, v]) => ({ id: typeof v === 'string' ? v : (v as Record<string, unknown>)?.id, keys: [k] }))
      : [];
  const refTarget = new Map(Object.entries(TEMPLATE_REFS).map(([t, ref]) => [ref, t]));
  for (const pass of ['ref', 'name'] as const) {
    for (const d of listed) {
      if (typeof d.id !== 'string' || !d.id.trim() || Object.values(found).includes(d.id.trim())) continue;
      for (const k of d.keys) {
        if (typeof k !== 'string') continue;
        const target = pass === 'ref' ? refTarget.get(k) : targetOf(k);
        if (target && !found[target]) {
          found[target] = d.id.trim();
          break;
        }
      }
    }
  }
  // What the upgrade adopted, for each target bound to the database it was adopted in.
  const adoptedProperties: AdoptedProperties = {};
  for (const [target, id] of Object.entries(found)) {
    if (explicit[target] && explicit[target] !== id) continue;
    const a = listed.find((d) => typeof d.id === 'string' && d.id.trim() === id)?.adopted;
    if (!a || typeof a !== 'object' || Array.isArray(a)) continue;
    const map = Object.fromEntries(Object.entries(a as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].length > 0));
    if (Object.keys(map).length) adoptedProperties[target] = map;
  }
  const bound = { ...found, ...explicit };
  const lacking = missingTargets(bound);
  if (lacking.length) {
    // Any database owned by a template install is either already bound for this install or belongs to
    // another install: krnl-serve stamps `templateInstallKey` and `templateRef` directly on each database
    // row (atomic with `db_list`, no page-list cap or TOCTOU window), and `excluded` covers legacy mocks.
    const excluded = templateDbIds ?? templateOwnedIds(await listInstallPages(client, opts.project, signal));
    const knownIds = new Set([...Object.values(found), ...Object.values(bound)]);
    const listArgs: Record<string, unknown> = opts.project ? { project: opts.project } : {};
    const listed = await client.call<unknown>('db_list', listArgs, signal);
    const rows = Array.isArray(listed) ? listed : listed && typeof listed === 'object' && Array.isArray((listed as { databases?: unknown }).databases) ? (listed as { databases: unknown[] }).databases : [];
    // Pass 1: recover surviving databases of THIS install (`wantedKey`) by their exact `templateRef`,
    // even if the install's page was hidden past `ui_page_list`'s cap and the database was renamed.
    // For workspace-root installs (`!opts.project`), restrict candidates to databases with no `projectId`
    // so recovery never binds or writes into another project's databases.
    const inTargetScope = (d: Record<string, unknown>): boolean =>
      Boolean(opts.project) || !(typeof d.projectId === 'string' && d.projectId.trim());
    if (wantedKey) {
      for (const d of rows as Array<Record<string, unknown>>) {
        if (!inTargetScope(d)) continue;
        const id = typeof d.id === 'string' ? d.id.trim() : '';
        if (!id || knownIds.has(id)) continue;
        const ownerKey = typeof d.templateInstallKey === 'string' ? d.templateInstallKey.trim() : '';
        const ownerInstallId = typeof d.templateInstallId === 'string' ? d.templateInstallId.trim() : '';
        const ref = typeof d.templateRef === 'string' ? d.templateRef : '';
        if (ownerKey !== wantedKey || !ref) continue;
        // When krnl-serve reports a per-install identity (`(install <id>)` or `templateInstallId`),
        // require it to match the recovering install so a different install sharing the same
        // `installKey` (custom or another built-in copy, or a restricted page's DB) is never bound.
        if (conflictInstallId) {
          if (ownerInstallId !== conflictInstallId) continue;
        } else if (ownerInstallId && ownerInstallId !== wantedInstallId) {
          continue;
        }
        const target = refTarget.get(ref);
        if (target && lacking.includes(target) && !bound[target]) {
          bound[target] = id;
          knownIds.add(id);
        }
      }
    }
    // Pass 2: match standalone (non-template-owned) databases by name for targets still missing.
    // A database stamped with any `templateInstallKey` is never reassigned to another target by display name.
    for (const d of rows as Array<Record<string, unknown>>) {
      if (!inTargetScope(d)) continue;
      const id = typeof d.id === 'string' ? d.id.trim() : '';
      if (!id || knownIds.has(id) || Object.values(bound).includes(id)) continue;
      const ownerKey = typeof d.templateInstallKey === 'string' && d.templateInstallKey.trim() ? d.templateInstallKey.trim() : null;
      if (ownerKey || excluded.has(id)) continue;
      const target = typeof d?.name === 'string' ? targetOf(d.name) : null;
      if (target && lacking.includes(target) && !bound[target]) {
        bound[target] = id;
        knownIds.add(id);
      }
    }
    for (const target of missingTargets(bound)) {
      // Never resent: a create whose answer was lost may have landed, and a second would be a
      // second database of that name. The next boot finds the one it made by name instead.
      const made = await client.call<{ id?: unknown }>(
        'db_create',
        { name: MADE_DATABASES[target], ...(opts.project ? { project: opts.project } : {}), properties: [{ name: 'Name', type: 'title' }, { name: SYNC_KEY, type: 'text' }] },
        signal,
        { idempotent: false },
      );
      if (typeof made?.id === 'string' && made.id.trim()) bound[target] = made.id.trim();
    }
  }
  return { bindings: complete(bound), adoptedProperties };
}

function complete(b: Bindings): Bindings {
  const missing = missingTargets(b);
  if (missing.length) throw new Error(`The binding has no database for: ${missing.join(', ')} (check targets or the ${BURN_TRACKER_TEMPLATE} install)`);
  return b;
}
