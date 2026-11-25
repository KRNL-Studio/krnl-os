// Regression tests for the runtime pieces the Phase 3B Round 1 fixes added: update-only row writes
// (finding 5), atomic credential writes (finding 8) and the durable nudge table (finding 11).

import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Redactor } from '../src/runtime/redact.js';
import { SCHEMA_VERSION, StateStore } from '../src/runtime/state.js';
import { Vault } from '../src/runtime/vault.js';
import { startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { keyProvider, ManualClock, openSidecar, tempDir } from './helpers/setup.js';

let tmp: ReturnType<typeof tempDir>;
let krnl: MockKrnl;
beforeEach(async () => {
  tmp = tempDir();
  krnl = await startMockKrnl();
});
afterEach(async () => {
  await krnl.close();
  tmp.cleanup();
});

describe('KrnlSinks.update (db_rows_update, by row id)', () => {
  it('updates by id, drops user-owned columns and the Sync key, reports a gone row and never recreates it', async () => {
    const row = krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', Owner: 'rohit', 'Hard cap': 10 });
    const { sidecar, logs } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock('2026-11-20T06:00:00Z'), connectors: {} });
    await sidecar.boot();
    const r = await sidecar.sinks.update('subscriptions', [
      { id: row.id, values: { Amount: 20, Owner: 'mallory', 'Hard cap': 0, 'Sync key': 'sub:evil', Decision: 'Cancel' } },
      { id: 'row_missing_1', values: { Amount: 1 } },
    ]);
    expect(r).toEqual({ updated: 1, missing: ['row_missing_1'], conflicts: [], refused: [] });
    expect(row.values).toEqual({ Name: 'Vercel', 'Sync key': 'sub:vercel', Owner: 'rohit', 'Hard cap': 10, Amount: 20 });
    expect(krnl.rows('subscriptions')).toHaveLength(1);
    expect(krnl.calls.filter((c) => c.action === 'db_rows_add')).toEqual([]);
    // One row per call, so each outcome is known; never more than krnl-serve's 50-row limit.
    for (const c of krnl.calls.filter((c) => c.action === 'db_rows_update')) expect(c.args.edits).toHaveLength(1);
    expect(logs.join('\n')).toContain('Dropped a user-owned column');
    // A malformed id is refused before anything is sent.
    await expect(sidecar.sinks.update('subscriptions', [{ id: '../x', values: { Amount: 1 } }])).rejects.toThrow('row id');
    await sidecar.close();
  });

  it('an expect precondition goes to krnl-serve by property id, which refuses a changed row (conflict) and writes nothing', async () => {
    const a = krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', 'Last charged': '2026-10-03' });
    const b = krnl.seed('subscriptions', { Name: 'GitHub', 'Last charged': '2026-10-04' });
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock('2026-11-20T06:00:00Z'), connectors: {} });
    await sidecar.boot();
    // Someone else writes a newer Last charged between the caller's read and this write.
    b.values['Last charged'] = '2026-11-10';
    const r = await sidecar.sinks.update('subscriptions', [
      { id: a.id, values: { 'Last charged': '2026-11-03' }, expect: { 'Sync key': 'sub:vercel', 'Last charged': '2026-10-03' } },
      { id: b.id, values: { 'Last charged': '2026-11-04' }, expect: { 'Sync key': null, 'Last charged': '2026-10-04' } },
    ]);
    expect(r).toEqual({ updated: 1, missing: [], conflicts: [b.id], refused: [] });
    expect(a.values['Last charged']).toBe('2026-11-03');
    expect(b.values['Last charged']).toBe('2026-11-10');
    // No read of its own: the precondition travels with each edit.
    expect(krnl.calls.filter((c) => c.action === 'db_query')).toEqual([]);
    expect(krnl.calls.filter((c) => c.action === 'db_rows_update').map((c) => (c.args.edits as Array<{ expect: unknown }>)[0]!.expect)).toEqual([
      { prop_sync_key: 'sub:vercel', prop_last_charged: '2026-10-03' },
      { prop_sync_key: null, prop_last_charged: '2026-10-04' },
    ]);
    await sidecar.close();
  });

  it('writes nothing when the schema cannot be read, and surfaces other errors', async () => {
    const row = krnl.seed('subscriptions', { Name: 'Vercel', Amount: 5 });
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock('2026-11-20T06:00:00Z'), connectors: {} });
    await sidecar.boot();
    krnl.intercept = (action) => (action === 'db_schema' ? { status: 500, body: { error: { code: 'internal', message: 'boom' } } } : undefined);
    await expect(sidecar.sinks.update('subscriptions', [{ id: row.id, values: { Amount: 20 } }])).rejects.toThrow('user-owned columns cannot be protected');
    krnl.intercept = (action) => (action === 'db_rows_update' ? { status: 500, body: { error: { code: 'internal', message: 'boom' } } } : undefined);
    await expect(sidecar.sinks.update('subscriptions', [{ id: row.id, values: { Amount: 20 } }])).rejects.toThrow();
    expect(row.values.Amount).toBe(5);
    await sidecar.close();
  });
});

describe('Vault.setMany', () => {
  it('writes a credential set in one step, deletes nulls, and validates every value before writing any', async () => {
    const v = await Vault.open({ dataDir: tmp.dir, workspaceId: 'ws_test', keyProvider: keyProvider() });
    await v.setMany('gmail', { client_id: 'client-1.apps', client_secret: 'GOCSPX-old-secret', refresh_token: '1//old-refresh' });
    await v.setMany('gmail', { client_id: 'client-2.apps', client_secret: null, refresh_token: '1//new-refresh' });
    expect(await v.get('gmail', 'client_id')).toBe('client-2.apps');
    expect(v.has('gmail', 'client_secret')).toBe(false);
    expect(await v.get('gmail', 'refresh_token')).toBe('1//new-refresh');
    await expect(v.setMany('gmail', { client_id: 'client-3.apps', refresh_token: 'x' })).rejects.toThrow('at least');
    expect(await v.get('gmail', 'client_id')).toBe('client-2.apps');
    v.close();
  });
});

describe('state.db v4: pending_nudges', () => {
  it('migrates a v3 file in place, keeping what it held', () => {
    const s = new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor: new Redactor() });
    s.putCursor('stripe', 'fees', 'default', { finalized: '2026-10' }, new Date('2026-11-20T00:00:00Z'));
    const path = s.path;
    s.close();
    // Back to v3: no nudge table.
    const raw = new DatabaseSync(path);
    raw.exec('DROP TABLE pending_nudges; PRAGMA user_version = 3');
    raw.close();
    const again = new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor: new Redactor() });
    expect(SCHEMA_VERSION).toBe(5);
    expect(again.getCursor('stripe', 'fees', 'default')).toEqual({ finalized: '2026-10' });
    again.requestNudge('stripe', 'fees', new Date('2026-11-20T00:00:00Z'));
    again.requestNudge('stripe', 'fees', new Date('2026-11-19T00:00:00Z'));
    // Coalesced, keeping the latest request.
    expect(again.pendingNudges()).toEqual([{ connector: 'stripe', stream: 'fees', requestedAt: new Date('2026-11-20T00:00:00Z'), claimedBy: null, claimedUntil: null, generation: 2 }]);
    // A clock that jumped back never leaves a claim or a request stuck in the future.
    expect(again.claimNudge('stripe', 'fees', 'w1', new Date('2026-11-20T00:00:00Z'), 3600_000)).not.toBeNull();
    again.reconcileClock(new Date('2026-01-01T00:00:00Z'), 60_000);
    expect(again.pendingNudges()[0]).toMatchObject({ requestedAt: new Date('2026-01-01T00:00:00Z'), claimedUntil: new Date('2026-01-01T00:01:00Z') });
    expect(again.claimNudge('stripe', 'fees', 'w2', new Date('2026-01-01T00:02:00Z'))).not.toBeNull();
    again.close();
  });
});

describe('Round 2 #9: nudge generations', () => {
  it('a second request in the same millisecond, from another connection, survives the first run finishing', () => {
    const a = new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor: new Redactor() });
    const b = new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor: new Redactor() });
    try {
      const t = new Date('2026-11-20T10:00:00.123Z');
      a.requestNudge('stripe', 'fees', t);
      const claim = a.claimNudge('stripe', 'fees', 'daemon', t)!;
      expect(claim).toEqual({ requestedAt: t, generation: 1 });
      // Same millisecond, other connection: the requested_at does not change, the generation does.
      b.requestNudge('stripe', 'fees', t);
      expect(b.pendingNudges()[0]).toMatchObject({ requestedAt: t, generation: 2, claimedBy: 'daemon' });
      a.finishNudge('stripe', 'fees', 'daemon', claim.generation);
      // Not deleted: released, so the newer request runs next.
      expect(b.pendingNudges()).toEqual([{ connector: 'stripe', stream: 'fees', requestedAt: t, claimedBy: null, claimedUntil: null, generation: 2 }]);
      const next = b.claimNudge('stripe', 'fees', 'cli', t)!;
      b.finishNudge('stripe', 'fees', 'cli', next.generation);
      expect(a.pendingNudges()).toEqual([]);
    } finally {
      a.close();
      b.close();
    }
  });

  it('migrates a v4 file (no generation column) to v5 in one transaction, keeping its nudges', () => {
    const s = new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor: new Redactor() });
    const path = s.path;
    s.close();
    const raw = new DatabaseSync(path);
    raw.exec(
      "DROP TABLE pending_nudges; CREATE TABLE pending_nudges (connector TEXT NOT NULL, stream TEXT NOT NULL, requested_at TEXT NOT NULL, claimed_by TEXT, claimed_until TEXT, PRIMARY KEY (connector, stream)); " +
        "INSERT INTO pending_nudges VALUES ('stripe', 'fees', '2026-11-20T00:00:00.000Z', NULL, NULL); PRAGMA user_version = 4",
    );
    raw.close();
    const again = new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor: new Redactor() });
    expect(again.pendingNudges()).toEqual([{ connector: 'stripe', stream: 'fees', requestedAt: new Date('2026-11-20T00:00:00Z'), claimedBy: null, claimedUntil: null, generation: 1 }]);
    again.close();
    const check = new DatabaseSync(path);
    expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(5);
    check.close();
  });
});

describe('Round 2 #8: one vault snapshot for a credential set', () => {
  it('getMany reads every name from one consistent snapshot, never mixing a concurrent relink', async () => {
    const v = await Vault.open({ dataDir: tmp.dir, workspaceId: 'ws_test', keyProvider: keyProvider() });
    await v.setMany('gmail', { client_id: 'client-old.apps', client_secret: 'GOCSPX-old-secret', refresh_token: '1//old-refresh' });
    const other = await Vault.open({ dataDir: tmp.dir, workspaceId: 'ws_test', keyProvider: keyProvider() });
    const names = ['client_id', 'client_secret', 'refresh_token'];
    const olds = { client_id: 'client-old.apps', client_secret: 'GOCSPX-old-secret', refresh_token: '1//old-refresh' };
    const news = { client_id: 'client-new.apps', refresh_token: '1//new-refresh' };
    // Relinks race many reads: every read is all old or all new.
    const reads: Array<Promise<Record<string, string>>> = [];
    const writes: Array<Promise<void>> = [];
    for (let i = 0; i < 20; i++) {
      reads.push(v.getMany('gmail', names));
      writes.push(other.setMany('gmail', i % 2 ? { ...olds } : { ...news, client_secret: null }));
      reads.push(v.getMany('gmail', names));
    }
    await Promise.all(writes);
    for (const r of await Promise.all(reads)) expect([olds, news]).toContainEqual(r);
    expect(await v.getMany('gmail', ['client_id', 'nope'])).toEqual({ client_id: (await v.get('gmail', 'client_id'))! });
    v.close();
    other.close();
  });
});
