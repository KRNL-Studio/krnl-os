import { describe, expect, it } from 'vitest';
import type { Row } from '../src/sdk.js';
import { capAlerts, parseBurnAlertsConfig, renewalAlerts, spikeAlerts } from '../src/connectors/burn-alerts.js';
import { addDays } from '../src/runtime/dates.js';

const cfg = parseBurnAlertsConfig({});
let n = 0;
const row = (values: Record<string, unknown>): Row => ({ id: `r${++n}`, ...values });

describe('renewal warnings', () => {
  const today = '2026-11-20';
  it('warns 0 to 3 days ahead, and not for cancelled subscriptions', () => {
    const rows = [0, 1, 2, 3, 4, -1].map((d) => row({ Name: `Sub ${d}`, 'Renews on': addDays(today, d), Amount: 999 }));
    rows.push(row({ Name: 'Cancelled', 'Renews on': addDays(today, 1), Status: 'Cancelled' }));
    rows.push(row({ Name: 'Decided', 'Renews on': addDays(today, 1), Status: 'Active', Decision: 'Cancel' }));
    rows.push(row({ Name: 'No date' }));
    const alerts = renewalAlerts(rows, today, null, cfg);
    expect(alerts.map((a) => a.key)).toEqual([0, 1, 2, 3].map((d) => `renewal:${rows[d]!.id}:${addDays(today, d)}`));
    expect(alerts.map((a) => a.severity)).toEqual(['warn', 'warn', 'info', 'info']);
    expect(alerts[1]!.title).toBe('Sub 1 renews tomorrow');
    expect(alerts[3]!.title).toBe('Sub 3 renews in 3 days');
    expect(alerts[0]!.body).toContain('₹999');
  });

  it('reads date cells in their KRNL shapes, in the configured time zone', () => {
    const rows = [row({ 'Renews on': { start: '2026-11-21' } }), row({ 'Renews on': '2026-11-22T20:00:00Z' }), row({ 'Renews on': Date.parse('2026-11-23T00:00:00+05:30') })];
    expect(renewalAlerts(rows, today, null, cfg).map((a) => a.key.split(':')[2])).toEqual(['2026-11-21', '2026-11-23', '2026-11-23']);
  });

  it('catches up on renewals missed since the last run, within the catch-up window', () => {
    const missed = row({ Name: 'Missed', 'Renews on': '2026-11-17' });
    const ancient = row({ Name: 'Ancient', 'Renews on': '2026-11-01' });
    expect(renewalAlerts([missed, ancient], today, '2026-11-15', cfg).map((a) => a.title)).toEqual(['Missed renewed 3 days ago']);
    expect(renewalAlerts([missed], today, null, cfg)).toEqual([]);
  });
});

describe('spend spikes', () => {
  const ledger = (amounts: Record<string, number>, provider = 'GitHub', account = 'acme') =>
    Object.entries(amounts).map(([Date, Amount]) => row({ Date, Amount, Provider: provider, Account: account }));
  const week = (each: number, until = '2026-11-18') => Object.fromEntries([...Array(7).keys()].map((i) => [addDays(until, -i), each]));

  it('alerts when a completed day is above twice the trailing 7-day mean', () => {
    const rows = ledger({ ...week(1000), '2026-11-19': 2001 });
    expect(spikeAlerts(rows, '2026-11-20', '2026-11-19', cfg).map((a) => a.key)).toEqual(['spike:github:acme:2026-11-19']);
    expect(spikeAlerts(ledger({ ...week(1000), '2026-11-19': 2000 }), '2026-11-20', '2026-11-19', cfg)).toEqual([]);
  });

  it('never alerts under the floor, however quiet the week was', () => {
    expect(spikeAlerts(ledger({ '2026-11-19': 999 }), '2026-11-20', '2026-11-19', cfg)).toEqual([]);
    expect(spikeAlerts(ledger({ '2026-11-19': 1001 }), '2026-11-20', '2026-11-19', cfg).map((a) => a.severity)).toEqual(['warn']);
  });

  it('sums a day across products, per provider and account, and checks each unchecked day', () => {
    const rows = [...ledger({ '2026-11-17': 700 }), ...ledger({ '2026-11-17': 700 }), ...ledger({ '2026-11-18': 5000 }, 'Vercel', 'team')];
    expect(spikeAlerts(rows, '2026-11-20', '2026-11-16', cfg).map((a) => a.key).sort()).toEqual(['spike:github:acme:2026-11-17', 'spike:vercel:team:2026-11-18']);
    // Today is not complete, so it is never judged.
    expect(spikeAlerts(ledger({ '2026-11-20': 9999 }), '2026-11-20', '2026-11-19', cfg)).toEqual([]);
  });
});

describe('caps', () => {
  const month = '2026-11';
  const metered = (Provider: string, mtd: number, eom: number, cap?: number, m = month) => row({ Provider, Month: m, 'MTD spend': mtd, 'EOM projection': eom, 'Hard cap': cap });

  it('warns at 80% and is critical at 100% of a provider cap, on MTD or projection', () => {
    const alerts = capAlerts([metered('GitHub', 500, 820, 1000), metered('Vercel', 1000, 1500, 1000), metered('AWS', 100, 200, 1000), metered('Old', 5000, 5000, 1000, '2026-10')], [], month, cfg);
    expect(alerts.map((a) => [a.key, a.severity])).toEqual([
      ['cap:github:default:2026-11:80', 'warn'],
      ['cap:vercel:default:2026-11:100', 'critical'],
    ]);
    expect(alerts[0]!.title).toBe('GitHub (default) is projected to reach 80% of its cap for 2026-11');
    expect(alerts[1]!.title).toBe('Vercel (default) is at its cap for 2026-11');
  });

  it('checks the total — metered plus monthly fixed subscriptions — against the total cap', () => {
    const subs = [row({ Amount: 120_000, Billing: 'Yearly' }), row({ Amount: 50_000 }), row({ Amount: 99_999, Status: 'Cancelled' })];
    const under = capAlerts([metered('GitHub', 100_000, 170_000)], subs, month, cfg); // 160k / 230k of 300k
    expect(under.map((a) => a.key)).toEqual([]);
    const warn = capAlerts([metered('GitHub', 100_000, 190_000)], subs, month, cfg); // 250k projected → 83%
    expect(warn.map((a) => a.key)).toEqual(['cap:total:2026-11:80']);
    const crit = capAlerts([metered('GitHub', 250_000, 260_000)], subs, month, cfg);
    expect(crit.map((a) => [a.key, a.severity])).toEqual([['cap:total:2026-11:100', 'critical']]);
  });

  it('defaults to a ₹3,00,000 total cap and validates its configuration', () => {
    expect(cfg).toMatchObject({ totalCap: 300_000, spikeFloor: 1000, timeZone: 'Asia/Kolkata', renewalDays: 3 });
    expect(() => parseBurnAlertsConfig({ totalCap: -1 })).toThrow('totalCap');
    expect(() => parseBurnAlertsConfig({ timeZone: 'Mars/Olympus' })).toThrow('timeZone');
  });
});
