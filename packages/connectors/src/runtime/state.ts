// The local, disposable cache: `<dataDir>/connectors/<workspaceId>/state.db` (node:sqlite, WAL,
// synchronous=FULL so a webhook acked with 200 survives a crash or power loss). It holds progress
// only — cursors, stream health, the webhook spool and posted alert keys — and never a secret:
// cursors and payloads are scrubbed field by field before they are written, errors are scrubbed,
// and webhook event ids and alert keys are stored only as SHA-256 hashes. Deleting it is safe; the
// next sync replays idempotently.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensurePrivateDir, ensurePrivateFile, workspaceDir } from './fs-secure.js';
import type { Redactor } from './redact.js';

export interface StreamRun {
  connector: string;
  stream: string;
  lastSuccessAt: Date | null;
  lastAttemptAt: Date | null;
  consecutiveFailures: number;
  nextRetryAt: Date | null;
  lastError: string | null;
}

export interface SpooledEvent {
  rowid: number;
  endpointId: string;
  /** SHA-256 of the event id the sender gave. */
  eventKey: string;
  receivedAt: Date;
  attempts: number;
  nextRetryAt: Date | null;
  failedAt: Date | null;
  lastError: string | null;
  payload: unknown;
}

const SCHEMA_VERSION = 2;
const TABLES = ['cursors', 'stream_runs', 'webhook_events', 'alerts_posted'];
const SCHEMA = `
CREATE TABLE IF NOT EXISTS cursors (
  connector TEXT NOT NULL, stream TEXT NOT NULL, key TEXT NOT NULL,
  value_json TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (connector, stream, key)
);
CREATE TABLE IF NOT EXISTS stream_runs (
  connector TEXT NOT NULL, stream TEXT NOT NULL,
  last_success_at TEXT, last_attempt_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT, last_error TEXT,
  PRIMARY KEY (connector, stream)
);
CREATE TABLE IF NOT EXISTS webhook_events (
  endpoint_id TEXT NOT NULL, event_key TEXT NOT NULL,
  received_at TEXT NOT NULL, processed_at TEXT, failed_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT, last_error TEXT,
  payload_json TEXT NOT NULL,
  UNIQUE (endpoint_id, event_key)
);
CREATE INDEX IF NOT EXISTS webhook_events_due ON webhook_events (processed_at, failed_at, next_retry_at);
CREATE TABLE IF NOT EXISTS alerts_posted (
  alert_hash TEXT PRIMARY KEY, message_id TEXT, posted_at TEXT NOT NULL
);
`;

const iso = (d: Date) => d.toISOString();
const date = (s: unknown) => (typeof s === 'string' ? new Date(s) : null);
export const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

export class StateStore {
  readonly path: string;
  private db: DatabaseSync;
  private readonly redactor: Redactor;
  // DatabaseSync#isOpen only exists from Node 22.15; we support 22.13.
  private closed = false;

  constructor(opts: { dataDir: string; workspaceId: string; redactor: Redactor }) {
    const dir = workspaceDir(opts.dataDir, opts.workspaceId);
    ensurePrivateDir(dir);
    this.path = join(dir, 'state.db');
    this.redactor = opts.redactor;
    for (const side of ['-wal', '-shm']) if (existsSync(this.path + side)) ensurePrivateFile(this.path + side);
    ensurePrivateFile(this.path);
    this.db = new DatabaseSync(this.path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
    const version = Number((this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    if (version !== SCHEMA_VERSION) {
      // A cache from another version is rebuilt rather than migrated: sinks are idempotent.
      for (const t of TABLES) this.db.exec(`DROP TABLE IF EXISTS ${t}`);
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }
    this.db.exec(SCHEMA);
    for (const side of ['-wal', '-shm']) if (existsSync(this.path + side)) ensurePrivateFile(this.path + side);
  }

  /** SQLite's `synchronous` level for this connection (2 = FULL). */
  synchronousLevel(): number {
    return Number((this.db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private cursorKey(key: string): string {
    if (typeof key !== 'string' || key.length === 0 || key.length > 500) throw new Error('Invalid cursor key');
    return this.redactor.scrub(key);
  }

  // ---- cursors ----

  getCursor<T>(connector: string, stream: string, key: string): T | undefined {
    const row = this.db.prepare('SELECT value_json FROM cursors WHERE connector = ? AND stream = ? AND key = ?').get(connector, stream, this.cursorKey(key)) as
      | { value_json: string }
      | undefined;
    return row ? (JSON.parse(row.value_json) as T) : undefined;
  }

  /** Commits staged cursors and records the success, in one transaction. */
  commitSuccess(connector: string, stream: string, cursors: Map<string, unknown>, at: Date): void {
    const put = this.db.prepare(
      'INSERT INTO cursors (connector, stream, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT (connector, stream, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
    );
    this.tx(() => {
      for (const [key, value] of cursors) put.run(connector, stream, this.cursorKey(key), this.redactor.stringify(value), iso(at));
      this.db
        .prepare(
          'INSERT INTO stream_runs (connector, stream, last_success_at, last_attempt_at, consecutive_failures, next_retry_at, last_error) ' +
            'VALUES (?, ?, ?, ?, 0, NULL, NULL) ON CONFLICT (connector, stream) DO UPDATE SET last_success_at = excluded.last_success_at, ' +
            'last_attempt_at = excluded.last_attempt_at, consecutive_failures = 0, next_retry_at = NULL, last_error = NULL',
        )
        .run(connector, stream, iso(at), iso(at));
    });
  }

  /** Records a failed run; returns the new consecutive failure count. */
  recordFailure(connector: string, stream: string, at: Date, error: string, nextRetryAt: Date): number {
    this.db
      .prepare(
        'INSERT INTO stream_runs (connector, stream, last_attempt_at, consecutive_failures, next_retry_at, last_error) VALUES (?, ?, ?, 1, ?, ?) ' +
          'ON CONFLICT (connector, stream) DO UPDATE SET last_attempt_at = excluded.last_attempt_at, ' +
          'consecutive_failures = stream_runs.consecutive_failures + 1, next_retry_at = excluded.next_retry_at, last_error = excluded.last_error',
      )
      .run(connector, stream, iso(at), iso(nextRetryAt), this.redactor.scrub(error).slice(0, 2000));
    return this.getRun(connector, stream).consecutiveFailures;
  }

  getRun(connector: string, stream: string): StreamRun {
    const r = this.db.prepare('SELECT * FROM stream_runs WHERE connector = ? AND stream = ?').get(connector, stream) as Record<string, unknown> | undefined;
    return {
      connector,
      stream,
      lastSuccessAt: date(r?.last_success_at),
      lastAttemptAt: date(r?.last_attempt_at),
      consecutiveFailures: Number(r?.consecutive_failures ?? 0),
      nextRetryAt: date(r?.next_retry_at),
      lastError: (r?.last_error as string | null | undefined) ?? null,
    };
  }

  runs(): StreamRun[] {
    const rows = this.db.prepare('SELECT connector, stream FROM stream_runs ORDER BY connector, stream').all() as { connector: string; stream: string }[];
    return rows.map((r) => this.getRun(r.connector, r.stream));
  }

  /**
   * After the wall clock moved backward: a last success "in the future" becomes now, and a retry
   * time further out than the longest backoff becomes now + that backoff — so nothing is silently
   * suppressed until the clock catches up. Returns how many rows changed.
   */
  reconcileClock(now: Date, maxBackoffMs: number): number {
    const n = iso(now);
    const cap = iso(new Date(now.getTime() + maxBackoffMs));
    let changed = 0;
    this.tx(() => {
      changed += Number(this.db.prepare('UPDATE stream_runs SET last_success_at = ? WHERE last_success_at > ?').run(n, n).changes);
      changed += Number(this.db.prepare('UPDATE stream_runs SET next_retry_at = ? WHERE next_retry_at > ?').run(cap, cap).changes);
      changed += Number(this.db.prepare('UPDATE webhook_events SET next_retry_at = ? WHERE next_retry_at > ?').run(cap, cap).changes);
    });
    return changed;
  }

  // ---- webhook spool ----

  /** Spools a verified delivery, durably. Returns false when (endpoint, event) was already spooled. */
  spoolEvent(endpointId: string, eventId: string, payload: unknown, at: Date): boolean {
    const r = this.db
      .prepare('INSERT OR IGNORE INTO webhook_events (endpoint_id, event_key, received_at, payload_json) VALUES (?, ?, ?, ?)')
      .run(endpointId, sha256(eventId), iso(at), this.redactor.stringify(payload));
    return Number(r.changes) === 1;
  }

  private event(r: Record<string, unknown>): SpooledEvent {
    return {
      rowid: Number(r.rowid),
      endpointId: r.endpoint_id as string,
      eventKey: r.event_key as string,
      receivedAt: new Date(r.received_at as string),
      attempts: Number(r.attempts),
      nextRetryAt: date(r.next_retry_at),
      failedAt: date(r.failed_at),
      lastError: (r.last_error as string | null) ?? null,
      payload: JSON.parse(r.payload_json as string),
    };
  }

  /** Unprocessed, not failed, due by `now`, after `afterRowid` — one page, oldest first. */
  dueEvents(now: Date, afterRowid = 0, limit = 100): SpooledEvent[] {
    const rows = this.db
      .prepare(
        'SELECT rowid, * FROM webhook_events WHERE processed_at IS NULL AND failed_at IS NULL AND (next_retry_at IS NULL OR next_retry_at <= ?) ' +
          'AND rowid > ? ORDER BY rowid LIMIT ?',
      )
      .all(iso(now), afterRowid, limit) as Record<string, unknown>[];
    return rows.map((r) => this.event(r));
  }

  /** Every event still waiting (due or backing off), oldest first. */
  pendingEvents(limit = 1000): SpooledEvent[] {
    const rows = this.db
      .prepare('SELECT rowid, * FROM webhook_events WHERE processed_at IS NULL AND failed_at IS NULL ORDER BY rowid LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.event(r));
  }

  failedEvents(limit = 50): SpooledEvent[] {
    const rows = this.db.prepare('SELECT rowid, * FROM webhook_events WHERE failed_at IS NOT NULL ORDER BY rowid DESC LIMIT ?').all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.event(r));
  }

  eventCounts(): { pending: number; failed: number; processed: number } {
    const r = this.db
      .prepare(
        'SELECT SUM(processed_at IS NULL AND failed_at IS NULL) AS pending, SUM(failed_at IS NOT NULL) AS failed, SUM(processed_at IS NOT NULL) AS processed FROM webhook_events',
      )
      .get() as Record<string, number | null>;
    return { pending: Number(r.pending ?? 0), failed: Number(r.failed ?? 0), processed: Number(r.processed ?? 0) };
  }

  markEventProcessed(rowid: number, at: Date): void {
    this.db.prepare('UPDATE webhook_events SET processed_at = ?, next_retry_at = NULL, last_error = NULL WHERE rowid = ?').run(iso(at), rowid);
  }

  /** Counts a failed attempt. Past `maxAttempts` the event is marked failed (replayable). */
  recordEventFailure(rowid: number, error: string, now: Date, nextRetryAt: Date, maxAttempts: number): { attempts: number; failed: boolean } {
    this.db
      .prepare(
        'UPDATE webhook_events SET attempts = attempts + 1, last_error = ?, next_retry_at = ?, ' +
          'failed_at = CASE WHEN attempts + 1 >= ? THEN ? ELSE NULL END WHERE rowid = ?',
      )
      .run(this.redactor.scrub(error).slice(0, 2000), iso(nextRetryAt), maxAttempts, iso(now), rowid);
    const r = this.db.prepare('SELECT attempts, failed_at FROM webhook_events WHERE rowid = ?').get(rowid) as { attempts: number; failed_at: string | null };
    return { attempts: Number(r.attempts), failed: r.failed_at !== null };
  }

  /** Puts failed events back in the queue. Returns how many. */
  replayFailedEvents(endpointId?: string): number {
    const sql = 'UPDATE webhook_events SET failed_at = NULL, attempts = 0, next_retry_at = NULL WHERE failed_at IS NOT NULL';
    const r = endpointId ? this.db.prepare(sql + ' AND endpoint_id = ?').run(endpointId) : this.db.prepare(sql).run();
    return Number(r.changes);
  }

  countEvents(endpointId?: string): number {
    const r = (endpointId
      ? this.db.prepare('SELECT COUNT(*) AS n FROM webhook_events WHERE endpoint_id = ?').get(endpointId)
      : this.db.prepare('SELECT COUNT(*) AS n FROM webhook_events').get()) as { n: number };
    return Number(r.n);
  }

  // ---- alerts already posted (a local guard in front of krnl-serve's own dedupe_key) ----

  alertPosted(key: string): boolean {
    return this.db.prepare('SELECT 1 FROM alerts_posted WHERE alert_hash = ?').get(sha256(key)) !== undefined;
  }

  recordAlert(key: string, messageId: string | null, at: Date): void {
    this.db.prepare('INSERT OR IGNORE INTO alerts_posted (alert_hash, message_id, posted_at) VALUES (?, ?, ?)').run(sha256(key), messageId, iso(at));
  }

  private tx(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}
