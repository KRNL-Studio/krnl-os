// The local, disposable cache: `<dataDir>/connectors/<workspaceId>/state.db` (node:sqlite, WAL).
// It holds progress only — cursors, stream health, the webhook spool and posted alert keys. It never
// holds a secret: every error and payload is scrubbed before it is written. Deleting it is safe; the
// next sync replays idempotently.

import { chmodSync, closeSync, existsSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensurePrivateDir, workspaceDir } from './fs-secure.js';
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
  endpointId: string;
  eventId: string;
  receivedAt: Date;
  attempts: number;
  payload: unknown;
}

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
  endpoint_id TEXT NOT NULL, event_id TEXT NOT NULL,
  received_at TEXT NOT NULL, processed_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  payload_json TEXT NOT NULL,
  UNIQUE (endpoint_id, event_id)
);
CREATE TABLE IF NOT EXISTS alerts_posted (
  alert_key TEXT PRIMARY KEY, message_id TEXT, posted_at TEXT NOT NULL
);
`;

const iso = (d: Date) => d.toISOString();
const date = (s: unknown) => (typeof s === 'string' ? new Date(s) : null);

export class StateStore {
  readonly path: string;
  private db: DatabaseSync;

  constructor(opts: { dataDir: string; workspaceId: string; redactor: Redactor }) {
    const dir = workspaceDir(opts.dataDir, opts.workspaceId);
    ensurePrivateDir(dir);
    this.path = join(dir, 'state.db');
    this.redactor = opts.redactor;
    if (!existsSync(this.path)) closeSync(openSync(this.path, 'a', 0o600));
    chmodSync(this.path, 0o600);
    this.db = new DatabaseSync(this.path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    for (const side of ['-wal', '-shm']) if (existsSync(this.path + side)) chmodSync(this.path + side, 0o600);
  }

  private readonly redactor: Redactor;

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  // ---- cursors ----

  getCursor<T>(connector: string, stream: string, key: string): T | undefined {
    const row = this.db.prepare('SELECT value_json FROM cursors WHERE connector = ? AND stream = ? AND key = ?').get(connector, stream, key) as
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
      for (const [key, value] of cursors) put.run(connector, stream, key, this.redactor.scrub(JSON.stringify(value ?? null)), iso(at));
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

  // ---- webhook spool ----

  /** Spools a verified delivery. Returns false when (endpoint, event) was already spooled. */
  spoolEvent(endpointId: string, eventId: string, payload: unknown, at: Date): boolean {
    const r = this.db
      .prepare('INSERT OR IGNORE INTO webhook_events (endpoint_id, event_id, received_at, payload_json) VALUES (?, ?, ?, ?)')
      .run(endpointId, eventId, iso(at), this.redactor.scrub(JSON.stringify(payload ?? null)));
    return Number(r.changes) === 1;
  }

  pendingEvents(maxAttempts = 10, limit = 100): SpooledEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM webhook_events WHERE processed_at IS NULL AND attempts < ? ORDER BY received_at, rowid LIMIT ?')
      .all(maxAttempts, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      endpointId: r.endpoint_id as string,
      eventId: r.event_id as string,
      receivedAt: new Date(r.received_at as string),
      attempts: Number(r.attempts),
      payload: JSON.parse(r.payload_json as string),
    }));
  }

  markEventProcessed(endpointId: string, eventId: string, at: Date): void {
    this.db.prepare('UPDATE webhook_events SET processed_at = ?, last_error = NULL WHERE endpoint_id = ? AND event_id = ?').run(iso(at), endpointId, eventId);
  }

  markEventFailed(endpointId: string, eventId: string, error: string): void {
    this.db
      .prepare('UPDATE webhook_events SET attempts = attempts + 1, last_error = ? WHERE endpoint_id = ? AND event_id = ?')
      .run(this.redactor.scrub(error).slice(0, 2000), endpointId, eventId);
  }

  countEvents(endpointId?: string): number {
    const r = (endpointId
      ? this.db.prepare('SELECT COUNT(*) AS n FROM webhook_events WHERE endpoint_id = ?').get(endpointId)
      : this.db.prepare('SELECT COUNT(*) AS n FROM webhook_events').get()) as { n: number };
    return Number(r.n);
  }

  // ---- alerts already posted (a local guard in front of krnl-serve's own dedupe_key) ----

  alertPosted(key: string): boolean {
    return this.db.prepare('SELECT 1 FROM alerts_posted WHERE alert_key = ?').get(key) !== undefined;
  }

  recordAlert(key: string, messageId: string | null, at: Date): void {
    this.db.prepare('INSERT OR IGNORE INTO alerts_posted (alert_key, message_id, posted_at) VALUES (?, ?, ?)').run(key, messageId, iso(at));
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
