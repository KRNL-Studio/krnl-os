// Acceptance 1: replaying syncs — including after a crash between the sinks' acknowledgements and
// the cursor commit, and after losing state.db entirely — never duplicates a row or an alert.

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { alertKeysIn, startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';

const ALERT_KEYS = ['cap:github:acme:2026-11:100', 'cap:github:acme:2026-11:80', 'renewal:row_1:2026-11-12', 'spike:github:acme:2026-11-09'];
import { fakeGithub, item, ManualClock, openSidecar, seedVault, tempDir } from './helpers/setup.js';

const T0 = '2026-11-10T03:30:00Z'; // 09:00 in Asia/Kolkata
const connectors = {
  github: { config: { owner: 'acme', ownerType: 'org', usdToInrRate: 85, currency: 'INR' } },
  'burn-alerts': { config: { timeZone: 'Asia/Kolkata', spikeFloor: 1000, totalCap: 300000 } },
};

let tmp: ReturnType<typeof tempDir>;
let krnl: MockKrnl;

beforeEach(async () => {
  tmp = tempDir();
  krnl = await startMockKrnl();
  await seedVault(tmp.dir, 'ws_test', { 'github/pat': 'ghp_replay_test_token_0123456789' });
  // People's own data: a subscription renewing in 2 days, and a cap on GitHub's metered row.
  krnl.seed('subscriptions', { Name: 'Figma', Amount: 4000, Currency: 'INR', 'Renews on': '2026-11-12', Status: 'Active' });
  krnl.seed('metered', { 'Sync key': 'metered:github:acme:2026-11', Provider: 'GitHub', Month: '2026-11', 'Hard cap': 5000, Owner: 'rohan', Decision: 'Keep' });
});

afterEach(async () => {
  await krnl.close();
  tmp.cleanup();
});

function usage() {
  const items = [];
  for (let d = 1; d <= 8; d++) items.push(item(`2026-11-${String(d).padStart(2, '0')}`, 'actions', 2), item(`2026-11-${String(d).padStart(2, '0')}`, 'copilot', 1));
  items.push(item('2026-11-09', 'actions', 60)); // ₹5,100: a spike, and the cap goes over
  return { '2026-11': items };
}

const snapshot = (k: MockKrnl) => ({
  expenses: k.rows('expenses').length,
  metered: k.rows('metered').length,
  subscriptions: k.rows('subscriptions').length,
  alerts: k.messages.length,
  alertKeys: alertKeysIn(k.messages, ALERT_KEYS),
});

describe('idempotent replay and crash recovery', () => {
  it('syncs three times, crashes before the cursor commit, restarts, and ends with the same rows and alerts', async () => {
    const gh = fakeGithub(usage());
    const clock = new ManualClock(T0);

    const first = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors, egressFetch: gh.fetch });
    for (let i = 0; i < 3; i++) {
      const results = await first.sidecar.syncOnce();
      expect(results.every((r) => r.ok), JSON.stringify(results)).toBe(true);
      clock.advance(60_000);
    }
    const before = snapshot(krnl);
    // 8 days × 2 products + day 9 actions.
    expect(before.expenses).toBe(17);
    // November, plus October fetched once as the previous month never finalized.
    expect(before.metered).toBe(2);
    expect(before.alertKeys).toEqual(['cap:github:acme:2026-11:100', 'renewal:row_1:2026-11-12', 'spike:github:acme:2026-11-09']);
    const cursorBefore = first.sidecar.state.getCursor<{ syncedAt: string }>('github', 'billing', 'default');
    // The user-owned columns survived three upserts of that row.
    const metered = krnl.rows('metered')[0]!.values;
    expect(metered).toMatchObject({ 'Hard cap': 5000, Owner: 'rohan', Decision: 'Keep', 'MTD spend': 7140 });
    await first.sidecar.close();

    // The process dies after krnl-serve acknowledged every write, before cursors commit.
    clock.advance(7 * 3600_000);
    const crashing = await openSidecar({
      dataDir: tmp.dir,
      krnl,
      clock,
      connectors,
      egressFetch: gh.fetch,
      faults: {
        beforeCommit() {
          throw new Error('simulated crash');
        },
      },
    });
    const postsBefore = krnl.calls.filter((c) => c.action === 'db_rows_add').length;
    await expect(crashing.sidecar.runStream('github', 'billing')).rejects.toThrow('simulated crash');
    await expect(crashing.sidecar.runStream('burn-alerts', 'daily')).rejects.toThrow('simulated crash');
    expect(krnl.calls.filter((c) => c.action === 'db_rows_add').length).toBeGreaterThan(postsBefore); // the writes did land
    // ... but nothing was committed locally: the old cursor and last success stand.
    expect(crashing.sidecar.state.getCursor('github', 'billing', 'default')).toEqual(cursorBefore);
    expect(crashing.sidecar.state.getRun('github', 'billing').lastSuccessAt?.toISOString()).toBe(new Date(Date.parse(T0) + 120_000).toISOString());
    crashing.sidecar.state.close();

    // Restart: everything replays, nothing duplicates.
    const restarted = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors, egressFetch: gh.fetch });
    const replay = await restarted.sidecar.syncOnce();
    expect(replay.every((r) => r.ok)).toBe(true);
    expect(snapshot(krnl)).toEqual(before);
    expect(restarted.sidecar.state.getCursor<{ syncedAt: string }>('github', 'billing', 'default')!.syncedAt).toBe(clock.now().toISOString());
    await restarted.sidecar.close();

    // state.db is a disposable cache: without it, krnl-serve's keys still prevent duplicates.
    for (const f of ['state.db', 'state.db-wal', 'state.db-shm']) rmSync(join(tmp.dir, 'connectors', 'ws_test', f), { force: true });
    const fresh = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors, egressFetch: gh.fetch });
    expect((await fresh.sidecar.syncOnce()).every((r) => r.ok)).toBe(true);
    expect(snapshot(krnl)).toEqual(before);
    // Each alert was sent again with its dedupe_key, and krnl-serve answered deduped: no new message.
    const posts = krnl.calls.filter((c) => c.action === 'post');
    expect(posts).toHaveLength(2 * before.alerts);
    expect(posts.every((c) => typeof c.args.dedupe_key === 'string')).toBe(true);
    expect(krnl.calls.some((c) => c.action === 'messages')).toBe(false);
    await fresh.sidecar.close();
  });

  it('batches db_rows_add at 500 rows, keyed by Sync key', async () => {
    const items = [];
    for (let d = 1; d <= 9; d++) for (let p = 0; p < 70; p++) items.push(item(`2026-11-0${d}`, `product${p}`, 1));
    const gh = fakeGithub({ '2026-11': items });
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: { github: connectors.github }, egressFetch: gh.fetch });
    expect((await sidecar.runStream('github', 'billing')).ok).toBe(true);
    const adds = krnl.calls.filter((c) => c.action === 'db_rows_add' && c.args.database === 'db_expenses');
    expect(adds.map((c) => (c.args.rows as unknown[]).length)).toEqual([500, 130]);
    // By the Sync key's property id, as every write names its columns.
    expect(adds.every((c) => c.args.key_property === 'prop_sync_key')).toBe(true);
    expect(krnl.rows('expenses')).toHaveLength(630);
    await sidecar.close();
  });

  it('waits out krnl-serve rate limits instead of failing', async () => {
    const gh = fakeGithub(usage());
    let limited = 2;
    krnl.intercept = (action) => {
      if (action === 'db_rows_add' && limited-- > 0) return { status: 429, body: { error: { code: 'rate_limited', message: 'Too many calls; try again in 2s' } }, headers: { 'retry-after': '2' } };
      return undefined;
    };
    const waits: number[] = [];
    const { sidecar } = await openSidecar({
      dataDir: tmp.dir,
      krnl,
      clock: new ManualClock(T0),
      connectors: { github: connectors.github },
      egressFetch: gh.fetch,
      sleep: async (ms) => void waits.push(ms),
    });
    expect((await sidecar.runStream('github', 'billing')).ok).toBe(true);
    expect(waits).toEqual([2000, 2000]);
    expect(krnl.rows('expenses')).toHaveLength(17);
    await sidecar.close();
  });
});
