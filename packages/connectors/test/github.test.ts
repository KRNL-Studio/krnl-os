import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { groupUsage, ledgerRows, meteredRow, monthsToFetch, parseGithubConfig, projection, usagePath } from '../src/connectors/github.js';
import { startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { fakeGithub, item, ManualClock, openSidecar, seedVault, tempDir } from './helpers/setup.js';

const cfg = parseGithubConfig({ owner: 'Acme', ownerType: 'org', usdToInrRate: 85, currency: 'inr' });

describe('github billing math', () => {
  it('groups usage items by day × product, net of discounts, within the month', () => {
    const groups = groupUsage(
      [
        item('2026-11-01', 'Actions', 1.5),
        item('2026-11-01', 'actions', 0.5),
        item('2026-11-01', 'copilot', 19),
        item('2026-11-02', 'actions', 2, { netAmount: undefined, grossAmount: 3, discountAmount: 1 }),
        item('2026-10-31', 'actions', 99), // another month's late item
        { date: 'garbage', product: 'actions', netAmount: 5 },
      ],
      '2026-11',
    );
    expect(groups).toEqual([
      { day: '2026-11-01', product: 'actions', usd: 2 },
      { day: '2026-11-01', product: 'copilot', usd: 19 },
      { day: '2026-11-02', product: 'actions', usd: 2 },
    ]);
  });

  it('keys ledger rows by owner, day and product, in rupees', () => {
    const rows = ledgerRows(cfg, [
      { day: '2026-11-01', product: 'copilot', usd: 19 },
      { day: '2026-11-02', product: 'actions', usd: 0 },
    ]);
    expect(rows).toEqual([
      expect.objectContaining({ key: 'led:github:acme:2026-11-01:copilot', Date: '2026-11-01', Amount: 1615, 'Amount (USD)': 19, Currency: 'INR', Provider: 'GitHub', Account: 'Acme' }),
    ]);
  });

  it('projects the month from completed days, and treats a past month as complete', () => {
    const now = new Date('2026-11-11T08:00:00Z'); // 10 completed days
    expect(projection('2026-11', now, 1000)).toEqual({ completedDays: 10, eom: 3000, complete: false });
    expect(projection('2026-10', now, 1000)).toEqual({ completedDays: 31, eom: 1000, complete: true });
    expect(projection('2026-11', new Date('2026-11-01T05:00:00Z'), 100).eom).toBe(3000);
    const m = meteredRow(cfg, '2026-11', now, [{ day: '2026-11-01', product: 'actions', usd: 10 }]);
    expect(m).toMatchObject({ key: 'metered:github:acme:2026-11', 'MTD spend': 850, 'EOM projection': 2550, Month: '2026-11' });
    expect(Object.keys(m)).not.toEqual(expect.arrayContaining(['Hard cap']));
  });

  it('fetches the previous month too during the first 3 days', () => {
    expect(monthsToFetch(new Date('2026-12-01T00:30:00Z'))).toEqual(['2026-11', '2026-12']);
    expect(monthsToFetch(new Date('2026-12-03T23:59:00Z'))).toEqual(['2026-11', '2026-12']);
    expect(monthsToFetch(new Date('2026-12-04T00:00:00Z'))).toEqual(['2026-12']);
    expect(monthsToFetch(new Date('2027-01-02T00:00:00Z'))).toEqual(['2026-12', '2027-01']);
  });

  it('builds user and organization paths', () => {
    expect(usagePath(cfg, '2026-03')).toBe('/organizations/Acme/settings/billing/usage?year=2026&month=3');
    expect(usagePath({ ...cfg, ownerType: 'user' }, '2026-11')).toBe('/users/Acme/settings/billing/usage?year=2026&month=11');
  });

  it('validates its configuration', () => {
    expect(() => parseGithubConfig({ owner: 'a/b', usdToInrRate: 85 })).toThrow('owner');
    expect(() => parseGithubConfig({ owner: 'acme' })).toThrow('usdToInrRate');
    expect(() => parseGithubConfig({ owner: 'acme', ownerType: 'team', usdToInrRate: 1 })).toThrow('ownerType');
    expect(parseGithubConfig({ owner: 'acme', currency: 'USD' }).usdToInrRate).toBe(1);
  });
});

describe('github billing stream', () => {
  let tmp: ReturnType<typeof tempDir>;
  let krnl: MockKrnl;
  beforeEach(async () => {
    tmp = tempDir();
    krnl = await startMockKrnl();
    await seedVault(tmp.dir, 'ws_test', { 'github/pat': 'ghp_stream_test_token_00000000' });
  });
  afterEach(async () => {
    await krnl.close();
    tmp.cleanup();
  });

  it('picks up late usage for last month, and never overwrites the user-owned columns', async () => {
    krnl.seed('metered', { 'Sync key': 'metered:github:acme:2026-11', 'Hard cap': 4000, Owner: 'rohit', Decision: 'Review', 'MTD spend': 1 });
    const gh = fakeGithub({
      '2026-11': [item('2026-11-29', 'actions', 10), item('2026-11-30', 'actions', 5)],
      '2026-12': [item('2026-12-01', 'copilot', 1)],
    });
    const clock = new ManualClock('2026-12-02T06:00:00Z');
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { github: { config: { owner: 'acme', ownerType: 'org', usdToInrRate: 85 } } }, egressFetch: gh.fetch });
    expect((await sidecar.runStream('github', 'billing')).ok).toBe(true);
    expect(gh.calls.map((c) => c.url)).toEqual([
      'https://api.github.com/organizations/acme/settings/billing/usage?year=2026&month=11',
      'https://api.github.com/organizations/acme/settings/billing/usage?year=2026&month=12',
    ]);
    expect(gh.calls[0]!.auth).toBe('Bearer ghp_stream_test_token_00000000');

    // Late usage on Nov 30 arrives after the first sync.
    gh.usage.set('2026-11', [item('2026-11-29', 'actions', 10), item('2026-11-30', 'actions', 7)]);
    clock.advance(6 * 3600_000);
    expect((await sidecar.runStream('github', 'billing')).ok).toBe(true);

    const ledger = Object.fromEntries(krnl.rows('expenses').map((r) => [r.values['Sync key'], r.values.Amount]));
    expect(ledger).toEqual({ 'led:github:acme:2026-11-29:actions': 850, 'led:github:acme:2026-11-30:actions': 595, 'led:github:acme:2026-12-01:copilot': 85 });
    const metered = Object.fromEntries(krnl.rows('metered').map((r) => [r.values['Sync key'], r.values]));
    expect(metered['metered:github:acme:2026-11']).toMatchObject({ 'MTD spend': 1445, 'EOM projection': 1445, 'Hard cap': 4000, Owner: 'rohit', Decision: 'Review' });
    expect(metered['metered:github:acme:2026-12']).toMatchObject({ 'MTD spend': 85, 'EOM projection': 2635 });
    // No row the connector sent carried a user-owned column.
    for (const c of krnl.calls.filter((c) => c.action === 'db_rows_add')) {
      for (const row of c.args.rows as Record<string, unknown>[]) for (const col of ['Hard cap', 'Owner', 'Decision']) expect(row).not.toHaveProperty(col);
    }
    expect(sidecar.state.getCursor('github', 'billing', 'default')).toMatchObject({ mtd: { '2026-11': 1445, '2026-12': 85 } });
    await sidecar.close();
  });

  it('fails cleanly, keeping the old cursor, when GitHub refuses', async () => {
    const gh = fakeGithub();
    gh.override = () => new Response('{"message":"Requires authentication"}', { status: 401 });
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock('2026-11-20T00:00:00Z'), connectors: { github: { config: { owner: 'acme', usdToInrRate: 85 } } }, egressFetch: gh.fetch });
    const r = await sidecar.runStream('github', 'billing');
    expect(r).toMatchObject({ ok: false, consecutiveFailures: 1 });
    expect(r.error).toContain('answered 401');
    expect(sidecar.state.getCursor('github', 'billing', 'default')).toBeUndefined();
    expect(krnl.rows('expenses')).toHaveLength(0);
    await sidecar.close();
  });
});
