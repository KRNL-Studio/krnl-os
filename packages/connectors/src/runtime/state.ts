// The local, disposable cache: `<dataDir>/connectors/<workspaceId>/state.db` (node:sqlite, WAL,
// synchronous=FULL so a webhook acked with 200 survives a crash or power loss). It holds progress
// only — cursors, stream health, the webhook spool and posted alert keys — and never a secret:
// cursors and payloads are scrubbed field by field before they are written, errors are scrubbed,
// and webhook event ids and alert keys are stored only as SHA-256 hashes. Deleting it is safe; the
// next sync replays idempotently. Upgrading never deletes it: older files are migrated in place.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensurePrivateFile, ensureWorkspaceDir } from './fs-secure.js';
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

export const SCHEMA_VERSION = 5;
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
  claimed_by TEXT, claimed_until TEXT,
  UNIQUE (endpoint_id, event_key)
);
CREATE INDEX IF NOT EXISTS webhook_events_due ON webhook_events (processed_at, failed_at, next_retry_at);
CREATE TABLE IF NOT EXISTS alerts_posted (
  alert_hash TEXT PRIMARY KEY, message_id TEXT, posted_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_nudges (
  connector TEXT NOT NULL, stream TEXT NOT NULL, requested_at TEXT NOT NULL,
  claimed_by TEXT, claimed_until TEXT,
  generation INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (connector, stream)
);
`;

export interface PendingNudge {
  connector: string;
  stream: string;
  requestedAt: Date;
  claimedBy: string | null;
  claimedUntil: Date | null;
  /** Bumped by every request: a run clears the nudge only if no request came after its claim. */
  generation: number;
}

/** How long a claimed webhook event stays claimed: longer than any run may take. */
export const EVENT_LEASE_MS = 15 * 60_000;

/** A message id worth keeping: short, plain, and nothing the scrubber would touch. */
function safeMessageId(id: unknown, redactor: Redactor): string | null {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) return null;
  return redactor.scrub(id) === id ? id : null;
}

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
    const dir = ensureWorkspaceDir(opts.dataDir, opts.workspaceId);
    this.path = join(dir, 'state.db');
    this.redactor = opts.redactor;
    for (const side of ['-wal', '-shm']) if (existsSync(this.path + side)) ensurePrivateFile(this.path + side);
    ensurePrivateFile(this.path);
    this.db = new DatabaseSync(this.path);
    // Refuse a newer file before touching its journal mode or anything else on disk.
    const existingVersion = Number((this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    if (existingVersion > SCHEMA_VERSION) {
      this.db.close();
      this.closed = true;
      throw new Error('state.db was written by a newer version of krnl-connectors');
    }
    // secure_delete: freed pages are zeroed, so nothing removed (or migrated away) lingers on disk.
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;');
    this.migrate();
    for (const side of ['-wal', '-shm']) if (existsSync(this.path + side)) ensurePrivateFile(this.path + side);
  }

  /**
   * Brings an older state.db up to SCHEMA_VERSION in one transaction, keeping everything in it: a
   * webhook delivery acknowledged with 200 is never thrown away, nor a cursor or a posted alert.
   * Round 1 files (unversioned) kept event ids and alert keys in plain text; they are hashed here.
   * A file from a newer version is refused rather than touched.
   */
  private migrate(): void {
    const db = this.db;
    const version = () => Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    if (version() === SCHEMA_VERSION) return void db.exec(SCHEMA);
    let rebuilt = false;
    this.tx(() => {
      const v = version(); // read again under the write lock: another process may have migrated
      if (v === SCHEMA_VERSION) return;
      if (v > SCHEMA_VERSION) throw new Error('state.db was written by a newer version of krnl-connectors');
      const columns = (t: string) => new Set((db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name));
      const events = columns('webhook_events');
      if (events.has('event_id')) {
        // Round 1: plain-text event ids and no backoff/failure columns. Rebuild, hashing the ids.
        db.exec('ALTER TABLE webhook_events RENAME TO webhook_events_v1');
        db.exec(SCHEMA);
        const put = db.prepare(
          'INSERT OR IGNORE INTO webhook_events (endpoint_id, event_key, received_at, processed_at, attempts, last_error, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        for (const r of db.prepare('SELECT * FROM webhook_events_v1 ORDER BY rowid').all() as Record<string, unknown>[]) {
          let payloadJson: string;
          try {
            // Scrub field by field so numbers inside JSON payloads are never corrupted.
            payloadJson = this.redactor.stringify(JSON.parse(String(r.payload_json)));
          } catch {
            payloadJson = JSON.stringify(this.redactor.scrub(String(r.payload_json)));
          }
          put.run(
            r.endpoint_id as string,
            sha256(String(r.event_id)),
            r.received_at as string,
            (r.processed_at as string | null) ?? null,
            Number(r.attempts ?? 0),
            r.last_error == null ? null : this.redactor.scrub(String(r.last_error)).slice(0, 2000),
            payloadJson,
          );
        }
        db.exec('DROP TABLE webhook_events_v1');
        rebuilt = true;
      } else if (events.size > 0) {
        for (const col of ['failed_at', 'next_retry_at', 'claimed_by', 'claimed_until']) {
          if (!events.has(col)) db.exec(`ALTER TABLE webhook_events ADD COLUMN ${col} TEXT`);
        }
      }
      const alerts = columns('alerts_posted');
      if (alerts.has('alert_key')) {
        db.exec('ALTER TABLE alerts_posted RENAME TO alerts_posted_v1');
        db.exec(SCHEMA);
        const put = db.prepare('INSERT OR IGNORE INTO alerts_posted (alert_hash, message_id, posted_at) VALUES (?, ?, ?)');
        for (const r of db.prepare('SELECT * FROM alerts_posted_v1').all() as Record<string, unknown>[]) {
          put.run(sha256(String(r.alert_key)), safeMessageId(r.message_id, this.redactor), r.posted_at as string);
        }
        db.exec('DROP TABLE alerts_posted_v1');
        rebuilt = true;
      }
      db.exec(SCHEMA);
      // v4 → v5: nudges gained a generation counter.
      if (!columns('pending_nudges').has('generation')) db.exec('ALTER TABLE pending_nudges ADD COLUMN generation INTEGER NOT NULL DEFAULT 1');
      // Message ids were once stored verbatim: keep only the ones that are plainly ids.
      for (const r of db.prepare('SELECT alert_hash, message_id FROM alerts_posted WHERE message_id IS NOT NULL').all() as { alert_hash: string; message_id: string }[]) {
        const safe = safeMessageId(r.message_id, this.redactor);
        if (safe !== r.message_id) db.prepare('UPDATE alerts_posted SET message_id = ? WHERE alert_hash = ?').run(safe, r.alert_hash);
      }
      // Webhook ordering moved from one cursor per endpoint to one per connector (per row key).
      db.exec(
        "INSERT INTO cursors (connector, stream, key, value_json, updated_at) SELECT connector, 'webhook', key, MAX(value_json), MAX(updated_at) " +
          "FROM cursors WHERE stream LIKE 'webhook:%' AND key LIKE 'last:%' GROUP BY connector, key ON CONFLICT (connector, stream, key) DO NOTHING",
      );
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
    if (rebuilt) {
      // The plain-text Round 1 rows are gone from the tables; make sure they are gone from the file.
      db.exec('VACUUM');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }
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

  /** Writes one cursor now, outside any run's commit (a connector's checkpoint). */
  putCursor(connector: string, stream: string, key: string, value: unknown, at: Date): void {
    this.db
      .prepare(
        'INSERT INTO cursors (connector, stream, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?) ' +
          'ON CONFLICT (connector, stream, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
      )
      .run(connector, stream, this.cursorKey(key), this.redactor.stringify(value), iso(at));
  }

  /** Commits staged cursors and records the success, in one transaction. */
  commitSuccess(connector: string, stream: string, cursors: Map<string, unknown>, at: Date, cursorScope = stream): void {
    const put = this.db.prepare(
      'INSERT INTO cursors (connector, stream, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT (connector, stream, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
    );
    const putMonotonic = this.db.prepare(
      'INSERT INTO cursors (connector, stream, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT (connector, stream, key) DO UPDATE SET ' +
        'value_json = CASE WHEN excluded.value_json > cursors.value_json THEN excluded.value_json ELSE cursors.value_json END, ' +
        'updated_at = CASE WHEN excluded.value_json > cursors.value_json THEN excluded.updated_at ELSE cursors.updated_at END',
    );
    this.tx(() => {
      for (const [key, value] of cursors) {
        const stmt = cursorScope === 'webhook' && key.startsWith('last:') ? putMonotonic : put;
        stmt.run(connector, cursorScope, this.cursorKey(key), this.redactor.stringify(value), iso(at));
      }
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
      changed += Number(this.db.prepare('UPDATE webhook_events SET claimed_until = ? WHERE claimed_until > ?').run(cap, cap).changes);
      changed += Number(this.db.prepare('UPDATE pending_nudges SET claimed_until = ? WHERE claimed_until > ?').run(cap, cap).changes);
      changed += Number(this.db.prepare('UPDATE pending_nudges SET requested_at = ? WHERE requested_at > ?').run(n, n).changes);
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

  /** Unprocessed, not failed, unclaimed (or its claim expired), due by `now`, after `afterRowid` — one page, oldest first. */
  dueEvents(now: Date, afterRowid = 0, limit = 100): SpooledEvent[] {
    const n = iso(now);
    const rows = this.db
      .prepare(
        'SELECT rowid, * FROM webhook_events WHERE processed_at IS NULL AND failed_at IS NULL AND (next_retry_at IS NULL OR next_retry_at <= ?) ' +
          'AND (claimed_until IS NULL OR claimed_until <= ?) AND rowid > ? ORDER BY rowid LIMIT ?',
      )
      .all(n, n, afterRowid, limit) as Record<string, unknown>[];
    return rows.map((r) => this.event(r));
  }

  /**
   * Claims one event for `owner` until `now + leaseMs`, atomically: only if it is still unprocessed,
   * not failed, due, unclaimed (or its claim expired), and no other event currently holds an active
   * unexpired claim (serializing webhook cursor reads/writes across processes). Returns the claimed
   * event, or null when another worker — this process or another — has an active claim. A crashed
   * worker's claim simply expires.
   */
  claimEvent(rowid: number, owner: string, now: Date, leaseMs = EVENT_LEASE_MS): SpooledEvent | null {
    const n = iso(now);
    const r = this.db
      .prepare(
        'UPDATE webhook_events SET claimed_by = ?, claimed_until = ? WHERE rowid = ? AND processed_at IS NULL AND failed_at IS NULL ' +
          'AND (next_retry_at IS NULL OR next_retry_at <= ?) AND (claimed_until IS NULL OR claimed_until <= ?) ' +
          'AND NOT EXISTS (SELECT 1 FROM webhook_events w2 WHERE w2.processed_at IS NULL AND w2.failed_at IS NULL AND w2.claimed_until IS NOT NULL AND w2.claimed_until > ?) ' +
          'RETURNING rowid, *',
      )
      .get(owner, iso(new Date(now.getTime() + leaseMs)), rowid, n, n, n) as Record<string, unknown> | undefined;
    return r ? this.event(r) : null;
  }

  /** Releases a claim held by `owner` without counting a failed attempt (used on orderly shutdown). */
  releaseEventClaim(rowid: number, owner: string): boolean {
    const r = this.db
      .prepare('UPDATE webhook_events SET claimed_by = NULL, claimed_until = NULL WHERE rowid = ? AND claimed_by = ? AND processed_at IS NULL')
      .run(rowid, owner);
    return Number(r.changes) === 1;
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

  /**
   * Marks a claimed event processed — and, in the same transaction, records the stream run it asks
   * for (`nudge`), so a crash between the two can never lose the nudge. False (and nothing changed)
   * when `owner` no longer holds the claim.
   */
  markEventProcessed(rowid: number, owner: string, at: Date, nudge?: { connector: string; stream: string }): boolean {
    let done = false;
    this.tx(() => {
      const r = this.db
        .prepare(
          'UPDATE webhook_events SET processed_at = ?, next_retry_at = NULL, last_error = NULL, claimed_by = NULL, claimed_until = NULL ' +
            'WHERE rowid = ? AND claimed_by = ? AND processed_at IS NULL',
        )
        .run(iso(at), rowid, owner);
      done = Number(r.changes) === 1;
      if (done && nudge) this.putNudge(nudge.connector, nudge.stream, at);
    });
    return done;
  }

  // ---- durable stream nudges ----

  private putNudge(connector: string, stream: string, at: Date): void {
    this.db
      .prepare(
        'INSERT INTO pending_nudges (connector, stream, requested_at) VALUES (?, ?, ?) ' +
          'ON CONFLICT (connector, stream) DO UPDATE SET requested_at = MAX(requested_at, excluded.requested_at), generation = pending_nudges.generation + 1',
      )
      .run(connector, stream, iso(at));
  }

  /** Asks for one more run of a stream (coalesced with any nudge already pending). */
  requestNudge(connector: string, stream: string, at: Date): void {
    this.putNudge(connector, stream, at);
  }

  pendingNudges(): PendingNudge[] {
    return (this.db.prepare('SELECT * FROM pending_nudges ORDER BY requested_at, connector, stream').all() as Record<string, unknown>[]).map((r) => ({
      connector: String(r.connector),
      stream: String(r.stream),
      requestedAt: new Date(String(r.requested_at)),
      claimedBy: (r.claimed_by as string | null) ?? null,
      claimedUntil: date(r.claimed_until),
      generation: Number(r.generation),
    }));
  }

  /**
   * Claims a pending nudge atomically (unclaimed, or its lease ran out), so the daemon and a CLI
   * replay never both run it. Returns the request time and generation the claim covers, or null.
   */
  claimNudge(connector: string, stream: string, owner: string, now: Date, leaseMs = EVENT_LEASE_MS): { requestedAt: Date; generation: number } | null {
    const r = this.db
      .prepare(
        'UPDATE pending_nudges SET claimed_by = ?, claimed_until = ? WHERE connector = ? AND stream = ? AND (claimed_by IS NULL OR claimed_until IS NULL OR claimed_until <= ?) RETURNING requested_at, generation',
      )
      .get(owner, iso(new Date(now.getTime() + leaseMs)), connector, stream, iso(now)) as { requested_at: string; generation: number } | undefined;
    return r ? { requestedAt: new Date(r.requested_at), generation: Number(r.generation) } : null;
  }

  /**
   * Finishes a claimed nudge after its run succeeded: removed if no newer nudge arrived meanwhile,
   * otherwise only released (so the newer one still runs).
   */
  finishNudge(connector: string, stream: string, owner: string, generation: number): void {
    this.tx(() => {
      // By generation, not time: a second request in the same millisecond still bumps it.
      const r = this.db.prepare('DELETE FROM pending_nudges WHERE connector = ? AND stream = ? AND claimed_by = ? AND generation = ?').run(connector, stream, owner, generation);
      if (Number(r.changes) === 0) this.releaseNudge(connector, stream, owner);
    });
  }

  releaseNudge(connector: string, stream: string, owner: string): void {
    this.db.prepare('UPDATE pending_nudges SET claimed_by = NULL, claimed_until = NULL WHERE connector = ? AND stream = ? AND claimed_by = ?').run(connector, stream, owner);
  }

  /** Drops a nudge for a stream that no longer exists. */
  dropNudge(connector: string, stream: string): void {
    this.db.prepare('DELETE FROM pending_nudges WHERE connector = ? AND stream = ? AND claimed_by IS NULL').run(connector, stream);
  }

  /**
   * Counts a failed attempt of a claimed event and releases the claim. Past `maxAttempts` the event
   * is marked failed (replayable). Null (and nothing changed) when `owner` no longer holds the claim,
   * so a slow worker can never undo what another worker finished.
   */
  recordEventFailure(rowid: number, owner: string, error: string, now: Date, nextRetryAt: Date, maxAttempts: number): { attempts: number; failed: boolean } | null {
    const r = this.db
      .prepare(
        'UPDATE webhook_events SET attempts = attempts + 1, last_error = ?, next_retry_at = ?, claimed_by = NULL, claimed_until = NULL, ' +
          'failed_at = CASE WHEN attempts + 1 >= ? THEN ? ELSE NULL END WHERE rowid = ? AND claimed_by = ? AND processed_at IS NULL RETURNING attempts, failed_at',
      )
      .get(this.redactor.scrub(error).slice(0, 2000), iso(nextRetryAt), maxAttempts, iso(now), rowid, owner) as { attempts: number; failed_at: string | null } | undefined;
    return r ? { attempts: Number(r.attempts), failed: r.failed_at !== null } : null;
  }

  /** Puts failed events back in the queue (due now, unclaimed). Returns how many. */
  replayFailedEvents(endpointId?: string): number {
    const sql = 'UPDATE webhook_events SET failed_at = NULL, attempts = 0, next_retry_at = NULL, claimed_by = NULL, claimed_until = NULL WHERE failed_at IS NOT NULL';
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

  /** Records a posted alert by its key's hash; the message id only if it is plainly an id (never anything secret-bearing). */
  recordAlert(key: string, messageId: string | null, at: Date): void {
    this.db.prepare('INSERT OR IGNORE INTO alerts_posted (alert_hash, message_id, posted_at) VALUES (?, ?, ?)').run(sha256(key), safeMessageId(messageId, this.redactor), iso(at));
  }

  /** The stored message id of a posted alert (tests and diagnostics). */
  alertMessageId(key: string): string | null | undefined {
    const r = this.db.prepare('SELECT message_id FROM alerts_posted WHERE alert_hash = ?').get(sha256(key)) as { message_id: string | null } | undefined;
    return r?.message_id;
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
