import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkTransaction,
  chargedDays,
  createStripeConnector,
  decimalsOf,
  feeMeteredRow,
  roundTo,
  dayTotal,
  feeLedgerRows,
  feeMinor,
  groupFees,
  monthBounds,
  parseStripeConfig,
  parseStripeSignature,
  PENDING_CHARGED,
  toMajor,
  verifyStripeSignature,
} from '../src/connectors/stripe.js';
import { fakeStripe, tx, upstreamFetch, type FakeStripe } from './helpers/fake-apis.js';
import { startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { ManualClock, openSidecar, seedVault, tempDir } from './helpers/setup.js';
import { StateStore } from '../src/runtime/state.js';
import { Redactor } from '../src/runtime/redact.js';

const API_KEY = 'rk_test_stripe_api_key_0001';
const WH_SECRET = 'whsec_stripe_signing_secret_0001';
const cfg = parseStripeConfig({ account: 'acme', usdToInrRate: 85, rates: { JPY: 0.56, KWD: 276 } });

describe('stripe fee math', () => {
  it('converts minor units, including zero- and three-decimal currencies', () => {
    expect(toMajor(1234, 'usd')).toBe(12.34);
    expect(toMajor(1234, 'JPY')).toBe(1234);
    expect(toMajor(1234, 'krw')).toBe(1234);
    expect(toMajor(1234, 'vnd')).toBe(1234);
    expect(toMajor(1234, 'kwd')).toBe(1.234);
    expect(toMajor(1234, 'bhd')).toBe(1.234);
    expect(toMajor(1234, 'inr')).toBe(12.34);
  });

  it("counts a transaction's fee, and Stripe's own charges billed as fee transactions", () => {
    expect(feeMinor({ type: 'charge', amount: 10_000, fee: 320 })).toBe(320);
    expect(feeMinor({ type: 'refund', amount: -10_000, fee: -20 })).toBe(-20);
    expect(feeMinor({ type: 'stripe_fee', amount: -500, fee: 0 })).toBe(500);
    expect(feeMinor({ type: 'payout', amount: -9_000, fee: 0 })).toBe(0);
    // Round 1 #10: a non-integer fee fails closed instead of counting as 0.
    expect(() => feeMinor({ type: 'charge', amount: 1, fee: 1.5 })).toThrow('whole number');
  });

  it('sums fees per UTC day and currency within the month, into the base currency', () => {
    const days = groupFees(
      [
        tx('2026-11-01T00:00:01Z', 320),
        tx('2026-11-01T23:59:59Z', 180),
        tx('2026-11-01T12:00:00Z', 50, 'jpy'),
        tx('2026-11-02T08:00:00Z', 1500, 'kwd'),
        tx('2026-10-31T23:59:59Z', 999),
        tx('2026-11-03T08:00:00Z', 0),
      ],
      '2026-11',
    );
    expect(days).toEqual([
      { day: '2026-11-01', minor: { usd: 500, jpy: 50 } },
      { day: '2026-11-02', minor: { kwd: 1500 } },
    ]);
    expect(dayTotal(days[0]!, cfg)).toBeCloseTo(5 * 85 + 50 * 0.56, 6);
    expect(dayTotal(days[1]!, cfg)).toBeCloseTo(1.5 * 276, 6);
    expect(() => dayTotal({ day: '2026-11-01', minor: { eur: 100 } }, cfg)).toThrow('add rates.EUR');
    expect(monthBounds('2026-12')).toEqual([Date.UTC(2026, 11, 1) / 1000, Date.UTC(2027, 0, 1) / 1000]);
  });

  it('writes a 0 row for a day whose fees were corrected away', () => {
    const rows = feeLedgerRows(cfg, [{ day: '2026-11-02', amount: 42.5 }], ['2026-11-01', '2026-11-02']);
    expect(rows.map((r) => [r.key, r.Amount])).toEqual([
      ['led:stripe:acme:2026-11-01:fees', 0],
      ['led:stripe:acme:2026-11-02:fees', 42.5],
    ]);
  });

  it('Round 1 #6: UGX is two-decimal in the API, and rows round to the base currency precision', () => {
    expect(decimalsOf('ugx')).toBe(2);
    expect(toMajor(500, 'ugx')).toBe(5);
    const ugx = parseStripeConfig({ account: 'acme', currency: 'UGX' });
    expect(dayTotal({ day: '2026-11-01', minor: { ugx: 500 } }, ugx)).toBe(5);
    // A three-decimal base keeps a fee of 0.004 KWD instead of rounding it to 0.
    const kwd = parseStripeConfig({ account: 'acme', currency: 'KWD' });
    const groups = [{ day: '2026-11-02', amount: dayTotal({ day: '2026-11-02', minor: { kwd: 4 } }, kwd) }];
    expect(groups[0]!.amount).toBe(0.004);
    expect(chargedDays(groups, 'KWD')).toEqual(['2026-11-02']);
    expect(feeLedgerRows(kwd, groups).map((r) => [r.key, r.Amount, r.Currency])).toEqual([['led:stripe:acme:2026-11-02:fees', 0.004, 'KWD']]);
    expect(feeMeteredRow(kwd, '2026-11', new Date('2026-11-03T00:00:00Z'), groups)['MTD spend']).toBe(0.004);
    // A zero-decimal base rounds to whole units, and the $0 comparison uses that precision too.
    const jpy = parseStripeConfig({ account: 'acme', currency: 'JPY' });
    expect(feeLedgerRows(jpy, [{ day: '2026-11-03', amount: 12.6 }]).map((r) => r.Amount)).toEqual([13]);
    expect(chargedDays([{ day: '2026-11-03', amount: 0.4 }], 'JPY')).toEqual([]);
    expect(roundTo(0.0049, 'INR')).toBe(0);
    expect(() => parseStripeConfig({ currency: 'ZZZ' })).toThrow('Stripe supports');
  });

  it('Round 2 #7: extrapolates at full precision before rounding to the base currency', () => {
    const jpy = parseStripeConfig({ account: 'acme', currency: 'JPY' });
    // November has 30 days; on the 2nd, one day is complete.
    const row = feeMeteredRow(jpy, '2026-11', new Date('2026-11-02T06:00:00Z'), [{ day: '2026-11-01', amount: 0.49 }]);
    expect(row['MTD spend']).toBe(0);
    expect(row['EOM projection']).toBe(15);
    const inr = parseStripeConfig({ account: 'acme' });
    expect(feeMeteredRow(inr, '2026-11', new Date('2026-11-02T06:00:00Z'), [{ day: '2026-11-01', amount: 0.004 }])['EOM projection']).toBe(0.12);
  });

  it('Round 1 #10: checks every balance transaction strictly', () => {
    const ok = tx('2026-11-02T10:00:00Z', 100);
    expect(() => checkTransaction(ok)).not.toThrow();
    const bad: Array<[Record<string, unknown>, string]> = [
      [{ ...ok, currency: 'zzz' }, 'unknown currency'],
      [{ ...ok, currency: 'USD' }, 'unknown currency'],
      [{ ...ok, created: '1730000000' }, 'created'],
      [{ ...ok, created: -5 }, 'created'],
      [{ ...ok, fee: 1.5 }, 'fee'],
      [{ ...ok, fee: '100' }, 'fee'],
      [{ ...ok, amount: Number.MAX_SAFE_INTEGER + 2 }, 'amount'],
      [{ ...ok, id: 'nope' }, 'id'],
      [{ ...ok, type: 7 }, 'type'],
    ];
    for (const [t, want] of bad) expect(() => checkTransaction(t), want).toThrow(want);
    expect(() => checkTransaction(ok, monthBounds('2026-12'))).toThrow('outside the requested month');
    expect(() => groupFees([ok, { ...ok, fee: 2.5 }], '2026-11')).toThrow('whole number');
  });

  it('validates its configuration and only declares the webhook secret when it has a webhook', () => {
    expect(() => parseStripeConfig({ account: 'a/b' })).toThrow('account');
    expect(() => parseStripeConfig({ currency: 'INR' })).not.toThrow();
    expect(() => parseStripeConfig({ rates: { EUR: -1 } })).toThrow('rates.EUR');
    expect(() => parseStripeConfig({ webhook: { toleranceSec: 0 } })).toThrow('toleranceSec');
    expect(createStripeConnector({}).secrets).toEqual(['api_key']);
    expect(createStripeConnector({}).webhooks).toBeUndefined();
    const withHook = createStripeConnector({ webhook: true });
    expect(withHook.secrets).toEqual(['api_key', 'webhook_secret']);
    expect(Object.keys(withHook.webhooks!)).toEqual(['stripe']);
  });
});

describe('Stripe-Signature', () => {
  const body = Buffer.from('{"id":"evt_1","type":"balance.available"}');
  const at = new Date('2026-11-20T10:00:00Z');
  const t = at.getTime() / 1000;
  const sig = (secret: string, ts: number, b = body) => createHmac('sha256', secret).update(`${ts}.`).update(b).digest('hex');

  it('accepts a valid signature among several v1 values, within the replay window', () => {
    expect(verifyStripeSignature(body, `t=${t},v1=${sig(WH_SECRET, t)}`, WH_SECRET, at)).toBe(true);
    expect(verifyStripeSignature(body, `t=${t},v1=${'0'.repeat(64)},v1=${sig(WH_SECRET, t)},v0=abc`, WH_SECRET, at)).toBe(true);
    expect(verifyStripeSignature(body, `t=${t - 299},v1=${sig(WH_SECRET, t - 299)}`, WH_SECRET, at)).toBe(true);
  });

  it('rejects a wrong secret, a changed body, a replay outside the window and malformed headers', () => {
    expect(verifyStripeSignature(body, `t=${t},v1=${sig('whsec_other_secret', t)}`, WH_SECRET, at)).toBe(false);
    expect(verifyStripeSignature(Buffer.from('{"id":"evt_1","amount":1}'), `t=${t},v1=${sig(WH_SECRET, t)}`, WH_SECRET, at)).toBe(false);
    expect(verifyStripeSignature(body, `t=${t - 301},v1=${sig(WH_SECRET, t - 301)}`, WH_SECRET, at)).toBe(false);
    expect(verifyStripeSignature(body, `t=${t + 301},v1=${sig(WH_SECRET, t + 301)}`, WH_SECRET, at)).toBe(false);
    expect(verifyStripeSignature(body, `t=${t - 600},v1=${sig(WH_SECRET, t - 600)}`, WH_SECRET, at, 900)).toBe(true);
    // The timestamp is signed: moving it breaks the signature.
    expect(verifyStripeSignature(body, `t=${t},v1=${sig(WH_SECRET, t - 1000)}`, WH_SECRET, at)).toBe(false);
    for (const h of [undefined, '', 'v1=abc', `t=${t}`, `t=abc,v1=${sig(WH_SECRET, t)}`, `t=${t},t=${t},v1=${sig(WH_SECRET, t)}`, 'x'.repeat(5000)]) {
      expect(verifyStripeSignature(body, h, WH_SECRET, at)).toBe(false);
    }
    expect(parseStripeSignature(`t=1,v1=${'a'.repeat(64)}`)).toEqual({ t: 1, v1: [Buffer.from('a'.repeat(64), 'hex')] });
  });
});

describe('stripe fees stream', () => {
  let tmp: ReturnType<typeof tempDir>;
  let krnl: MockKrnl;
  let stripe: FakeStripe;
  beforeEach(async () => {
    tmp = tempDir();
    krnl = await startMockKrnl();
    stripe = fakeStripe();
    await seedVault(tmp.dir, 'ws_test', { 'stripe/api_key': API_KEY, 'stripe/webhook_secret': WH_SECRET });
  });
  afterEach(async () => {
    await krnl.close();
    tmp.cleanup();
  });

  const open = (clock: ManualClock, config: Record<string, unknown> = {}) =>
    openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { stripe: { config: { account: 'acme', usdToInrRate: 85, ...config } } }, egressFetch: upstreamFetch({ stripe }).fetch });
  const ledger = () => Object.fromEntries(krnl.rows('expenses').map((r) => [r.values['Sync key'], r.values.Amount]));

  it('pages through every transaction, fetches last month in its late window, and projects the month', async () => {
    stripe.pageSize = 2;
    stripe.txs.push(
      tx('2026-11-29T10:00:00Z', 100),
      tx('2026-11-30T10:00:00Z', 200),
      tx('2026-12-01T10:00:00Z', 300),
      tx('2026-12-01T11:00:00Z', 100),
      tx('2026-12-01T12:00:00Z', 0, 'usd', { type: 'stripe_fee', amount: -500 }),
      tx('2026-12-02T03:00:00Z', 1000),
    );
    const clock = new ManualClock('2026-12-02T06:00:00Z');
    const { sidecar } = await open(clock);
    expect((await sidecar.runStream('stripe', 'fees')).ok).toBe(true);
    const urls = stripe.calls.map((c) => c.url);
    expect(urls.every((u) => u.searchParams.get('limit') === '100')).toBe(true);
    expect(urls.map((u) => [u.searchParams.get('created[gte]'), u.searchParams.get('starting_after') !== null])).toEqual([
      [String(Date.UTC(2026, 10, 1) / 1000), false],
      [String(Date.UTC(2026, 11, 1) / 1000), false],
      [String(Date.UTC(2026, 11, 1) / 1000), true],
    ]);
    expect(stripe.calls.every((c) => c.auth === `Bearer ${API_KEY}`)).toBe(true);
    expect(ledger()).toEqual({
      'led:stripe:acme:2026-11-29:fees': 85,
      'led:stripe:acme:2026-11-30:fees': 170,
      'led:stripe:acme:2026-12-01:fees': 765,
      'led:stripe:acme:2026-12-02:fees': 850,
    });
    const metered = Object.fromEntries(krnl.rows('metered').map((r) => [r.values['Sync key'], r.values]));
    expect(metered['metered:stripe:acme:2026-11']).toMatchObject({ 'MTD spend': 255, 'EOM projection': 255, Currency: 'INR', Provider: 'Stripe' });
    // One completed day (765) projected over 31; today's partial spend counts in the MTD only.
    expect(metered['metered:stripe:acme:2026-12']).toMatchObject({ 'MTD spend': 1615, 'EOM projection': 23715 });
    await sidecar.close();
  });

  it('fails rather than write a partial month past maxPages', async () => {
    stripe.pageSize = 1;
    stripe.txs.push(tx('2026-11-10T10:00:00Z', 100), tx('2026-11-11T10:00:00Z', 100), tx('2026-11-12T10:00:00Z', 100));
    const { sidecar } = await open(new ManualClock('2026-11-20T06:00:00Z'), { maxPages: 2 });
    const r = await sidecar.runStream('stripe', 'fees');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('run past 2 pages');
    expect(krnl.rows('expenses')).toHaveLength(0);
    await sidecar.close();
  });

  it('corrects a refunded fee back to 0 across a failed run and a month rollover', async () => {
    const fee = tx('2026-11-30T10:00:00Z', 400);
    stripe.txs.push(fee);
    const clock = new ManualClock('2026-11-30T12:00:00Z');
    // The metered write fails after the ledger row landed: the run fails, the cursor stays put.
    krnl.intercept = (action, args) => (action === 'db_rows_add' && args.database === 'db_metered' ? { status: 500, body: { error: { code: 'internal', message: 'boom' } } } : undefined);
    const { sidecar } = await open(clock);
    // October was finalized by an earlier run: only November is fetched.
    sidecar.state.putCursor('stripe', 'fees', 'default', { finalized: '2026-10', charged: {} }, clock.now());
    expect((await sidecar.runStream('stripe', 'fees')).ok).toBe(false);
    expect(ledger()).toEqual({ 'led:stripe:acme:2026-11-30:fees': 340 });
    expect(sidecar.state.getCursor('stripe', 'fees', PENDING_CHARGED)).toEqual({ '2026-11': ['2026-11-30'] });
    krnl.intercept = undefined;

    // The fee disappears (refunded) and the month rolls over past the late window.
    stripe.txs.length = 0;
    clock.set('2026-12-05T06:00:00Z');
    sidecar.state.putCursor('stripe', 'fees', 'default', { finalized: '2026-11', charged: {} }, clock.now());
    expect((await sidecar.runStream('stripe', 'fees')).ok).toBe(true);
    expect(ledger()).toEqual({ 'led:stripe:acme:2026-11-30:fees': 0 });
    expect(sidecar.state.getCursor('stripe', 'fees', PENDING_CHARGED)).toEqual({});
    await sidecar.close();
  });

  it('a signed webhook nudges a poll, spools only id/type/time, and is debounced', async () => {
    const clock = new ManualClock('2026-11-20T10:00:00Z');
    stripe.txs.push(tx('2026-11-20T09:00:00Z', 250));
    const { sidecar } = await open(clock, { webhook: { endpoint: 'stripe' } });
    const server: Server = sidecar.webhookServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (evt: Record<string, unknown>, opts: { secret?: string; t?: number } = {}) => {
      const body = JSON.stringify(evt);
      const t = opts.t ?? Math.floor(clock.now().getTime() / 1000);
      const v1 = createHmac('sha256', opts.secret ?? WH_SECRET).update(`${t}.${body}`).digest('hex');
      return fetch(`${base}/hooks/stripe`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${v1}` } });
    };
    try {
      const evt = { id: 'evt_1Abc', type: 'charge.succeeded', created: 1, data: { object: { amount: 999_999, fee: 999_999, billing_details: { email: 'customer.pii@example.com', name: 'Jane Customer' } } } };
      expect((await post(evt, { secret: 'whsec_wrong_secret_value' })).status).toBe(401);
      expect((await post(evt, { t: Math.floor(clock.now().getTime() / 1000) - 3600 })).status).toBe(401);
      expect(stripe.calls).toHaveLength(0);
      expect((await post(evt)).status).toBe(200);
      await sidecar.drainEvents();
      // The poll ran and recorded the real fee — never the webhook's amounts.
      expect(stripe.calls.length).toBeGreaterThan(0);
      expect(krnl.rows('expenses').map((r) => [r.values['Sync key'], r.values.Amount])).toEqual([['led:stripe:acme:2026-11-20:fees', 212.5]]);

      // A redelivery is a duplicate; a new event within a minute does not poll again.
      expect(await (await post(evt)).json()).toEqual({ ok: true, duplicate: true });
      const polls = stripe.calls.length;
      expect((await post({ ...evt, id: 'evt_2Abc' })).status).toBe(200);
      await sidecar.drainEvents();
      expect(stripe.calls.length).toBe(polls);
      clock.advance(61_000);
      expect((await post({ ...evt, id: 'evt_3Abc' })).status).toBe(200);
      await sidecar.drainEvents();
      expect(stripe.calls.length).toBeGreaterThan(polls);
      expect(sidecar.state.eventCounts()).toMatchObject({ processed: 3, failed: 0, pending: 0 });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await sidecar.close();
    }
    const db = readFileSync(join(tmp.dir, 'connectors', 'ws_test', 'state.db')).toString('latin1');
    for (const s of ['customer.pii@example.com', 'Jane Customer', 'billing_details', '999999']) expect(db).not.toContain(s);
  });

  it('Round 1 #10: one malformed transaction next to valid ones writes nothing — not even a $0 correction', async () => {
    const clock = new ManualClock('2026-12-02T06:00:00Z');
    // November had a charged day before; December's page holds one bad item among good ones.
    stripe.txs.push(tx('2026-11-29T10:00:00Z', 100), tx('2026-12-01T10:00:00Z', 300), tx('2026-12-01T11:00:00Z', 1.5), tx('2026-12-01T12:00:00Z', 200));
    const { sidecar } = await open(clock);
    sidecar.state.putCursor('stripe', 'fees', 'default', { finalized: '2026-10', charged: { '2026-11': ['2026-11-15'] } }, clock.now());
    const r = await sidecar.runStream('stripe', 'fees');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('whole number');
    expect(krnl.rows('expenses')).toHaveLength(0);
    expect(krnl.rows('metered')).toHaveLength(0);
    expect(krnl.calls.filter((c) => c.action === 'db_rows_add')).toHaveLength(0);
    await sidecar.close();
  });

  it('Round 1 #10: unknown currencies, invalid created times and stalled pagination fail before any write', async () => {
    const cases: Array<[(s: FakeStripe) => void, string]> = [
      [(s) => s.txs.push(tx('2026-11-10T10:00:00Z', 100), tx('2026-11-11T10:00:00Z', 100, 'xyz')), 'unknown currency'],
      [(s) => s.txs.push(tx('2026-11-10T10:00:00Z', 100), { ...tx('2026-11-11T10:00:00Z', 100), created: Date.parse('2026-11-11T10:00:00Z') / 1000 + 0.5 }), 'created'],
      [
        (s) => {
          s.txs.push(tx('2026-11-10T10:00:00Z', 100), tx('2026-11-11T10:00:00Z', 100));
          // Every page claims more but returns the same items: starting_after never advances.
          s.handle = (call) => {
            s.calls.push(call);
            return new Response(JSON.stringify({ object: 'list', data: [s.txs[0]], has_more: true }), { status: 200, headers: { 'content-type': 'application/json' } });
          };
        },
        'stalled',
      ],
    ];
    for (const [arrange, want] of cases) {
      stripe = fakeStripe();
      arrange(stripe);
      const { sidecar } = await open(new ManualClock('2026-11-20T06:00:00Z'));
      sidecar.state.putCursor('stripe', 'fees', 'default', { finalized: '2026-10', charged: { '2026-11': ['2026-11-01'] } }, new Date('2026-11-20T06:00:00Z'));
      const r = await sidecar.runStream('stripe', 'fees');
      expect(r.ok, want).toBe(false);
      expect(r.error).toContain(want);
      expect(krnl.rows('expenses')).toHaveLength(0);
      expect(krnl.rows('metered')).toHaveLength(0);
      await sidecar.close();
    }
  });

  it('Round 1 #6: writes UGX fees as 5 UGX for 500 minor units, and keeps 0.004 KWD', async () => {
    stripe.txs.push(tx('2026-11-10T10:00:00Z', 500, 'ugx'), tx('2026-11-11T10:00:00Z', 4, 'kwd'));
    const { sidecar } = await open(new ManualClock('2026-11-20T06:00:00Z'), { currency: 'UGX', rates: { KWD: 12_000 } });
    sidecar.state.putCursor('stripe', 'fees', 'default', { finalized: '2026-10', charged: {} }, new Date('2026-11-20T06:00:00Z'));
    expect((await sidecar.runStream('stripe', 'fees')).ok).toBe(true);
    expect(ledger()).toEqual({ 'led:stripe:acme:2026-11-10:fees': 5, 'led:stripe:acme:2026-11-11:fees': 48 });
    await sidecar.close();
    krnl.databases.get('db_expenses')!.rows.length = 0;
    const { sidecar: k } = await open(new ManualClock('2026-11-20T06:00:00Z'), { currency: 'KWD', rates: { UGX: 0.0001 } });
    k.state.putCursor('stripe', 'fees', 'default', { finalized: '2026-10', charged: {} }, new Date('2026-11-20T06:00:00Z'));
    expect((await k.runStream('stripe', 'fees')).ok).toBe(true);
    expect(ledger()).toEqual({ 'led:stripe:acme:2026-11-10:fees': 0.001, 'led:stripe:acme:2026-11-11:fees': 0.004 });
    await k.close();
  });

  it('Round 1 #13: refuses a secret key (sk_…) without echoing it, and calls nothing', async () => {
    const SK = 'sk_live_should_never_be_echoed_0001';
    await seedVault(tmp.dir, 'ws_test', { 'stripe/api_key': SK });
    stripe.txs.push(tx('2026-11-10T10:00:00Z', 100));
    const logs: string[] = [];
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock('2026-11-20T06:00:00Z'), connectors: { stripe: { config: { account: 'acme' } } }, egressFetch: upstreamFetch({ stripe }).fetch, logs });
    const r = await sidecar.runStream('stripe', 'fees');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('restricted key (rk_live_… or rk_test_…)');
    expect(JSON.stringify(r) + logs.join('\n') + JSON.stringify(sidecar.status())).not.toContain(SK);
    expect(JSON.stringify(r) + logs.join('\n')).not.toContain('should_never');
    expect(stripe.calls).toHaveLength(0);
    await sidecar.close();
  });

  describe('Round 1 #11: durable webhook nudges', () => {
    const spool = (sidecar: Awaited<ReturnType<typeof open>>['sidecar'], id: string, when: Date) => {
      expect(sidecar.state.spoolEvent('stripe', `id:${id}`, { id, type: 'charge.succeeded', created: 1 }, when)).toBe(true);
    };

    it('a lone event during the cooldown still polls once the cooldown is over', async () => {
      const clock = new ManualClock('2026-11-20T10:00:00Z');
      stripe.txs.push(tx('2026-11-20T09:00:00Z', 250));
      const { sidecar } = await open(clock, { webhook: true });
      sidecar.state.putCursor('stripe', 'fees', 'default', { finalized: '2026-10', charged: {} }, clock.now());
      expect((await sidecar.runStream('stripe', 'fees')).ok).toBe(true);
      const polls = stripe.calls.length;
      clock.advance(10_000);
      spool(sidecar, 'evt_lone1', clock.now());
      await sidecar.drainEvents();
      expect(stripe.calls.length).toBe(polls);
      expect(sidecar.state.pendingNudges().map((n) => [n.connector, n.stream])).toEqual([['stripe', 'fees']]);
      expect((sidecar.status().events as { pendingNudges: unknown[] }).pendingNudges).toHaveLength(1);
      // No new event arrives; the next pass of the worker loop runs the nudge.
      clock.advance(51_000);
      await sidecar.drainEvents();
      expect(stripe.calls.length).toBeGreaterThan(polls);
      expect(sidecar.state.pendingNudges()).toEqual([]);
      await sidecar.close();
    });

    it('the nudge is recorded with the event, and survives a shutdown before it was dispatched', async () => {
      const clock = new ManualClock('2026-11-20T10:00:00Z');
      stripe.txs.push(tx('2026-11-20T09:00:00Z', 250));
      const first = await open(clock, { webhook: true });
      first.sidecar.state.putCursor('stripe', 'fees', 'default', { finalized: '2026-10', charged: {} }, clock.now());
      expect((await first.sidecar.runStream('stripe', 'fees')).ok).toBe(true);
      spool(first.sidecar, 'evt_shut1', clock.now());
      await first.sidecar.drainEvents();
      expect(first.sidecar.state.eventCounts()).toMatchObject({ processed: 1, pending: 0 });
      await first.sidecar.close();
      const polls = stripe.calls.length;
      // A fresh process, after the cooldown: the nudge is still there and runs.
      clock.advance(120_000);
      const second = await open(clock, { webhook: true });
      expect(second.sidecar.state.pendingNudges()).toHaveLength(1);
      await second.sidecar.drainEvents();
      expect(stripe.calls.length).toBeGreaterThan(polls);
      expect(second.sidecar.state.pendingNudges()).toEqual([]);
      await second.sidecar.close();
    });

    it('a nudge claimed by another worker (CLI replay vs daemon) is neither run twice nor dropped', async () => {
      const clock = new ManualClock('2026-11-20T10:00:00Z');
      stripe.txs.push(tx('2026-11-20T09:00:00Z', 250));
      const { sidecar } = await open(clock, { webhook: true });
      sidecar.state.putCursor('stripe', 'fees', 'default', { finalized: '2026-10', charged: {} }, clock.now());
      // The other process, on the same state.db.
      const other = new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor: new Redactor() });
      try {
        other.requestNudge('stripe', 'fees', clock.now());
        const claim = other.claimNudge('stripe', 'fees', 'cli:1', clock.now(), 60_000);
        expect(claim).not.toBeNull();
        await sidecar.drainEvents();
        expect(stripe.calls).toHaveLength(0);
        // A second claim fails while the first holds; a new request during the run is kept.
        expect(sidecar.state.claimNudge('stripe', 'fees', 'daemon', clock.now())).toBeNull();
        clock.advance(1_000);
        other.requestNudge('stripe', 'fees', clock.now());
        other.finishNudge('stripe', 'fees', 'cli:1', claim!.generation);
        expect(other.pendingNudges()).toHaveLength(1);
        expect(other.pendingNudges()[0]!.claimedBy).toBeNull();
        // Now the daemon runs it, once, and clears it.
        await sidecar.drainEvents();
        expect(stripe.calls.length).toBeGreaterThan(0);
        expect(sidecar.state.pendingNudges()).toEqual([]);
        // A claim whose holder died expires with its lease.
        other.requestNudge('stripe', 'fees', clock.now());
        expect(other.claimNudge('stripe', 'fees', 'cli:dead', clock.now(), 60_000)).not.toBeNull();
        clock.advance(61_000);
        const polls = stripe.calls.length;
        await sidecar.drainEvents();
        expect(stripe.calls.length).toBeGreaterThan(polls);
        expect(sidecar.state.pendingNudges()).toEqual([]);
      } finally {
        other.close();
        await sidecar.close();
      }
    });

    it('a failed nudged run keeps the nudge for the next pass', async () => {
      const clock = new ManualClock('2026-11-20T10:00:00Z');
      const { sidecar } = await open(clock, { webhook: true });
      sidecar.state.putCursor('stripe', 'fees', 'default', { finalized: '2026-10', charged: {} }, clock.now());
      stripe.handle = (call) => (stripe.calls.push(call), new Response('{}', { status: 500 }));
      spool(sidecar, 'evt_fail1', clock.now());
      await sidecar.drainEvents();
      expect(stripe.calls.length).toBeGreaterThan(0);
      expect(sidecar.state.pendingNudges()).toHaveLength(1);
      expect(sidecar.state.pendingNudges()[0]!.claimedBy).toBeNull();
      await sidecar.close();
    });
  });
});
