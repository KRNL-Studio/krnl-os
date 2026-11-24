// @krnl/connectors/sdk — the contract a connector is written against.
//
// This module has no runtime dependencies and imports nothing: a connector can depend on it alone.
// Everything a connector may touch arrives through its SyncContext, so the sidecar decides what a
// connector can reach (its declared hosts), which secrets it can read (its declared names), and when
// its progress counts (cursors commit only after every row and alert it wrote was acknowledged).

/** Milliseconds, or a string such as `'30s'`, `'15m'`, `'6h'` or `'1d'`. */
export type Duration = number | `${number}${'s' | 'm' | 'h' | 'd'}`;

/** A value a connector can write into a database column. */
export type Cell = string | number | boolean | null | string[];

/** A date cell as `query` reads it (krnl-serve keeps dates as `{ start, end }`). */
export type DateCell = { start: string; end?: string | null };

/**
 * A value an update may `expect` a column to hold: anything a connector writes, or a date exactly
 * as `query` read it.
 */
export type ExpectValue = Cell | DateCell;

/** A database row as a connector reads it: its id, and its values by column name. */
export type Row = { id: string; [prop: string]: unknown };

export type RowQuery = {
  /** Keep only rows whose column equals the value (or one of the values, for an array). */
  filter?: Record<string, unknown>;
  limit?: number;
  cursor?: string | null;
};

/** A webhook request exactly as it arrived; `rawBody` holds the bytes the sender signed. */
export interface RawRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  rawBody: Buffer;
  /** When the sidecar received it. A webhook handler's `ctx.now` is this time too. */
  receivedAt: Date;
}

export interface Stream<Cfg> {
  every: Duration;
  /** Also run when the machine wakes from sleep, even before `every` has passed. */
  onWake?: boolean;
  sync(ctx: SyncContext<Cfg>): Promise<void>;
}

export interface Connector<Cfg = unknown> {
  id: string;
  /** The only secret names `ctx.secret()` will return; any other name throws. */
  secrets: readonly string[];
  /** The only hosts `ctx.fetch()` will reach, over HTTPS; redirects elsewhere are refused. */
  hosts: readonly string[];
  /** Validates the connector's configuration, throwing on anything it cannot use. */
  config(input: unknown): Cfg;
  streams?: Record<string, Stream<Cfg>>;
  /** Webhook handlers by endpoint id: requests to `POST /hooks/<endpointId>` reach them. */
  webhooks?: Record<string, WebhookHandler<Cfg>>;
}

export interface SyncContext<Cfg> {
  config: Cfg;
  /** When the run started — or, for a webhook handler, when the delivery was received. */
  now: Date;
  signal: AbortSignal;
  /** When this stream (or webhook endpoint) last finished cleanly, or null if it never has. */
  lastSuccessAt: Date | null;
  secret(name: string): Promise<string>;
  /**
   * Several declared secrets read from ONE vault snapshot, so a set that belongs together (an OAuth
   * client and its refresh token) is never mixed across a concurrent relink. Unset names are absent.
   */
  secrets(names: readonly string[]): Promise<Record<string, string>>;
  /**
   * A stable, non-reversible tag for this workspace (16 hex characters), for marking what a
   * connector creates in an account several workspaces may share.
   */
  workspaceTag: string;
  fetch: typeof fetch;
  cursor: CursorStore;
  /** Idempotent writes to a target database, keyed by each row's `key`. */
  rows(target: string): IdempotentUpsert;
  query(target: string, q?: RowQuery): Promise<Row[]>;
  alert: AlertEmitter;
  log(msg: string, data?: Record<string, unknown>): void;
}

export interface CursorStore {
  get<T>(key?: string): Promise<T | undefined>;
  /** Staged in memory; committed only after every upsert and alert of this run was acknowledged. */
  set<T>(value: T, key?: string): void;
  /**
   * Written durably now, whether or not this run succeeds — for facts that must survive a failed
   * run, such as "these rows may have been written" (a write-ahead note). Also staged, like `set`.
   */
  checkpoint<T>(value: T, key?: string): Promise<void>;
}

export interface IdempotentUpsert {
  upsert(rows: Array<{ key: string } & Record<string, Cell>>): Promise<{ created: number; updated: number }>;
  /**
   * Update-only writes to existing rows, by their row id (never by key): a row that was deleted or
   * archived meanwhile is reported in `missing`, never recreated. The `Sync key` and user-owned
   * columns are dropped, exactly as for `upsert`.
   *
   * `expect` is a precondition krnl-serve checks in the same write (`db_rows_update` with `expect`):
   * if any of those columns no longer holds the expected value (null: empty; a value as `query`
   * read it), nothing is written and the row is reported in `conflicts`. Read it again and decide.
   * A precondition krnl-serve cannot check (a hidden or computed property) is refused, not raced:
   * nothing is written and the row is reported in `refused` (and logged as an error).
   */
  update(rows: Array<{ id: string; values: Record<string, Cell>; expect?: Record<string, ExpectValue> }>): Promise<{ updated: number; missing: string[]; conflicts: string[]; refused: string[] }>;
}

export type Severity = 'info' | 'warn' | 'critical';

export interface Alert {
  /** Stable identity, 1 to 200 characters: the same key never posts twice (krnl-serve's `dedupe_key`). */
  key: string;
  title: string;
  body: string;
  severity: Severity;
}

export interface AlertEmitter {
  emit(a: Alert): Promise<{ created: boolean }>;
}

export interface WebhookHandler<Cfg> {
  /** Checks the signature over `req.rawBody`. Return false (or throw) to answer 401. */
  verify(req: RawRequest, secret: (name: string) => Promise<string>): Promise<boolean>;
  /** A stable id for the delivery, so a redelivery is recognised and ignored. Prefer the sender's own delivery id. */
  eventId(req: RawRequest): string;
  handle(event: unknown, ctx: SyncContext<Cfg>): Promise<void>;
  /**
   * What to spool for a verified delivery (and later pass to `handle`). Defaults to the parsed JSON
   * body; a handler whose sender puts personal data in its events keeps only the fields it needs.
   * Throw to answer 400.
   */
  payload?(req: RawRequest): unknown;
  /**
   * A stream of the same connector to run once an event was handled — a webhook that only says
   * "something changed" — debounced, and never while that stream is backing off after failures.
   */
  nudge?: string;
}

export const defineConnector = <C>(c: Connector<C>): Connector<C> => c;
