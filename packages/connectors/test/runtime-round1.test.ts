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
    expect(r).toEqual({ updated: 1, missing: ['row_missing_1'] });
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
    expect(SCHEMA_VERSION).toBe(4);
    expect(again.getCursor('stripe', 'fees', 'default')).toEqual({ finalized: '2026-10' });
    again.requestNudge('stripe', 'fees', new Date('2026-11-20T00:00:00Z'));
    again.requestNudge('stripe', 'fees', new Date('2026-11-19T00:00:00Z'));
    // Coalesced, keeping the latest request.
    expect(again.pendingNudges()).toEqual([{ connector: 'stripe', stream: 'fees', requestedAt: new Date('2026-11-20T00:00:00Z'), claimedBy: null, claimedUntil: null }]);
    // A clock that jumped back never leaves a claim or a request stuck in the future.
    expect(again.claimNudge('stripe', 'fees', 'w1', new Date('2026-11-20T00:00:00Z'), 3600_000)).not.toBeNull();
    again.reconcileClock(new Date('2026-01-01T00:00:00Z'), 60_000);
    expect(again.pendingNudges()[0]).toMatchObject({ requestedAt: new Date('2026-01-01T00:00:00Z'), claimedUntil: new Date('2026-01-01T00:01:00Z') });
    expect(again.claimNudge('stripe', 'fees', 'w2', new Date('2026-01-01T00:02:00Z'))).not.toBeNull();
    again.close();
  });
});
