// Where connector output lands in KRNL OS: rows into the workspace's burn-tracker databases
// (`db_rows_add` keyed by "Sync key", so a replay updates instead of duplicating), alerts into
// #burn-alerts (`post` with a dedupe_key, so a retry never posts twice), health via `checkin`.

import type { Alert, Cell, Row, RowQuery } from '../sdk.js';
import type { KrnlClient } from './krnl-client.js';
import type { Logger } from './redact.js';
import type { StateStore } from './state.js';

export const SYNC_KEY = 'Sync key';
/** Columns people own. A connector never writes them, whatever it sends. */
export const USER_OWNED = Object.freeze(['Decision', 'Owner', 'Hard cap']);
export const ROWS_PER_CALL = 500;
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
  constructor(
    private readonly client: KrnlClient,
    private bindings: Bindings,
    private readonly state: StateStore,
    private readonly opts: SinkOptions,
  ) {}

  setBindings(b: Bindings): void {
    this.bindings = { ...b };
  }

  databaseFor(target: string): string {
    const id = this.bindings[target];
    if (!id) throw new Error(`No database is bound to target "${target}"`);
    return id;
  }

  async upsert(target: string, rows: Array<{ key: string } & Record<string, unknown>>, signal?: AbortSignal): Promise<{ created: number; updated: number }> {
    const database = this.databaseFor(target);
    const shaped = rows.map((r) => {
      if (typeof r.key !== 'string' || r.key.length === 0 || r.key.length > 500) throw new Error('Every row needs a key');
      const out: Record<string, Cell> = { [SYNC_KEY]: r.key };
      for (const [col, v] of Object.entries(r)) {
        if (col === 'key' || col === SYNC_KEY) continue;
        if (USER_OWNED.includes(col)) {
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
      const r = await this.client.call<{ added?: number; updated?: number; ids?: unknown[] }>(
        'db_rows_add',
        { database, rows: chunk, key_property: SYNC_KEY },
        signal,
      );
      const added = Number(r?.added ?? 0);
      created += added;
      updated += Number(r?.updated ?? chunk.length - added);
    }
    return { created, updated };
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
    const r = await this.client.call<{ id?: string; deduped?: boolean }>('post', args, signal);
    this.state.recordAlert(alert.key, r?.id ? String(r.id) : null, at);
    return { created: r?.deduped !== true };
  }

  async checkin(doing: string): Promise<void> {
    await this.client.call('checkin', { doing: doing.slice(0, 200) });
  }
}

/**
 * The database ids for each target: explicit ones from configuration, otherwise from installing
 * burn-tracker@v1 (idempotent: an installed template answers with the databases it already made).
 */
export async function resolveBindings(
  client: KrnlClient,
  opts: { targets?: Bindings; template?: string; project?: string },
): Promise<Bindings> {
  const wanted = Object.keys(BURN_TRACKER_TARGETS);
  const explicit = { ...(opts.targets ?? {}) };
  if (wanted.every((t) => explicit[t])) return explicit;
  const args: Record<string, unknown> = { template: opts.template ?? BURN_TRACKER_TEMPLATE };
  if (opts.project) args.project = opts.project;
  const r = await client.call<{ databases?: unknown }>('template_install', args);
  const found: Bindings = {};
  const consider = (key: string, id: unknown) => {
    const k = key.toLowerCase().trim();
    for (const [target, names] of Object.entries(BURN_TRACKER_TARGETS)) {
      if ((k === target || names.includes(k)) && typeof id === 'string') found[target] = id;
    }
  };
  const dbs = r?.databases;
  if (Array.isArray(dbs)) {
    for (const d of dbs as Array<Record<string, unknown>>) consider(String(d.key ?? d.name ?? ''), d.id ?? d.databaseId);
  } else if (dbs && typeof dbs === 'object') {
    for (const [k, v] of Object.entries(dbs)) consider(k, typeof v === 'string' ? v : (v as Record<string, unknown>)?.id);
  }
  return { ...found, ...explicit };
}
