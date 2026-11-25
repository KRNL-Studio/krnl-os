// Regression tests for the Round 2 review of the gmail connector (findings 2-6 and 11).

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authenticated, matchSubscription, parseAuthResults, tokenizeAuthResults, type GmailCursor } from '../src/connectors/gmail.js';
import { findAmounts, parseFrom, parseReceipt } from '../src/connectors/gmail-parsers.js';
import { fakeGmail, fakeToken, upstreamFetch, type FakeGmail, type Mail } from './helpers/fake-apis.js';
import { startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { ManualClock, openSidecar, seedVault, tempDir } from './helpers/setup.js';

const at = (iso: string) => Date.parse(iso);
const DAY = 86_400_000;
const GOOGLE = { 'gmail/client_id': 'client-1234.apps.googleusercontent.com', 'gmail/client_secret': 'GOCSPX-gmail-secret-0001', 'gmail/refresh_token': '1//gmail-refresh-token-0001' };

const vercel: Mail = {
  id: 'v1paid',
  from: 'Vercel Inc. <invoice@vercel.com>',
  subject: 'Your Vercel receipt',
  at: at('2026-11-03T10:00:00Z'),
  plain: 'Pro plan - monthly\nAmount paid $20.00\nInvoice number: 4F2A1B3C-0007',
};

let tmp: ReturnType<typeof tempDir>;
let krnl: MockKrnl;
let gmail: FakeGmail;
beforeEach(async () => {
  tmp = tempDir();
  krnl = await startMockKrnl();
  gmail = fakeGmail();
  await seedVault(tmp.dir, 'ws_test', GOOGLE);
});
afterEach(async () => {
  await krnl.close();
  tmp.cleanup();
});

async function open(clock: ManualClock, config: Record<string, unknown> = {}) {
  const up = upstreamFetch({ token: fakeToken(), gmail });
  const h = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { gmail: { config } }, egressFetch: up.fetch });
  return { ...h, calls: up.calls };
}
const cursorOf = (sidecar: { state: { getCursor<T>(c: string, s: string, k: string): T | undefined } }) => sidecar.state.getCursor<GmailCursor>('gmail', 'receipts', 'default')!;
const updates = () => krnl.calls.filter((c) => c.action === 'db_rows_update');
const alerts = () => krnl.messages.map((m) => m.text).join('\n');

describe('#2 strict RFC 5322 From, and requireAuth:false writes nothing', () => {
  it('takes the address only from outside quoted strings and comments', () => {
    expect(parseFrom('"Billing <billing@vercel.com>" <spoof@shared.example>')).toEqual({ name: 'Billing <billing@vercel.com>', address: 'spoof@shared.example', domain: 'shared.example' });
    expect(parseFrom('"Vercel \\"Billing\\"" <invoice@vercel.com>')).toEqual({ name: 'Vercel "Billing"', address: 'invoice@vercel.com', domain: 'vercel.com' });
    expect(parseFrom('Vercel (billing <billing@vercel.com>) <spoof@shared.example>')).toMatchObject({ address: 'spoof@shared.example' });
    expect(parseFrom('Vercel <invoice@vercel.com> (a (nested \\) comment))')).toMatchObject({ name: 'Vercel', address: 'invoice@vercel.com' });
    expect(parseFrom('invoice@vercel.com')).toEqual({ name: '', address: 'invoice@vercel.com', domain: 'vercel.com' });
    expect(parseFrom('"Anthropic, PBC" <invoice@anthropic.com>')).toMatchObject({ name: 'Anthropic, PBC', address: 'invoice@anthropic.com' });
  });

  it('refuses anything but exactly one mailbox, and unclosed quotes or comments', () => {
    for (const h of [
      'invoice@vercel.com, spoof@shared.example',
      'Vercel <invoice@vercel.com>, Spoof <spoof@shared.example>',
      '<invoice@vercel.com> <spoof@shared.example>',
      'Vercel <<invoice@vercel.com>>',
      'Vercel <invoice@vercel.com',
      'Team: invoice@vercel.com;',
      '"Billing <billing@vercel.com> <spoof@shared.example>',
      'Vercel (comment <invoice@vercel.com>',
      'Vercel ) <invoice@vercel.com>',
      'a@b@vercel.com',
      'two words@vercel.com',
      'x'.repeat(1001) + ' <a@vercel.com>',
    ]) {
      expect(parseFrom(h), h).toBeNull();
    }
  });

  it('with requireAuth false, an unauthenticated receipt only alerts: no expenses, no subscriptions', async () => {
    gmail.add({ ...vercel, auth: null });
    const row = krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel' });
    const { sidecar } = await open(new ManualClock('2026-11-20T06:00:00Z'), { requireAuth: false });
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(krnl.rows('expenses')).toEqual([]);
    expect(updates()).toEqual([]);
    expect(row.values).toEqual({ Name: 'Vercel', 'Sync key': 'sub:vercel' });
    expect(alerts()).toContain('not authenticated by Gmail');
    // The same mail authenticated is recorded.
    gmail.add({ ...vercel, id: 'v2paid' });
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(krnl.rows('expenses')).toHaveLength(1);
    await sidecar.close();
  });
});

describe('#3 the history snapshot time, not the finish time, bounds the recovery search', () => {
  it('a Nov 1 snapshot finished on Nov 5 searches from Oct 30 after a 404', async () => {
    for (let i = 0; i < 40; i++) gmail.add({ ...vercel, id: `old${i}`, at: at('2026-10-25T10:00:00Z') + i * 60_000 });
    const clock = new ManualClock('2026-11-01T06:00:00Z');
    const { sidecar } = await open(clock, { maxMessages: 30 });
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(cursorOf(sidecar).pendingSearch!.capturedAt).toBe('2026-11-01T06:00:00.000Z');
    clock.set('2026-11-05T06:00:00Z');
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    const c = cursorOf(sidecar);
    expect(c.pendingSearch).toBeUndefined();
    expect(c.lastSyncedAt).toBe('2026-11-05T06:00:00.000Z');
    expect(c.historyCapturedAt).toBe('2026-11-01T06:00:00.000Z');

    gmail.expiredBelow = Number.MAX_SAFE_INTEGER;
    clock.advance(30 * 60_000);
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(gmail.queries.at(-1)).toContain(`after:${Math.floor((at('2026-11-01T06:00:00Z') - 2 * DAY) / 1000)}`);
    // Oct 30, not Nov 3 (lastSyncedAt minus 2 days).
    expect(new Date(Number(/after:(\d+)/.exec(gmail.queries.at(-1)!)![1]) * 1000).toISOString().slice(0, 10)).toBe('2026-10-30');
    await sidecar.close();
  });

  it('a history read records when its watermark was read', async () => {
    const clock = new ManualClock('2026-11-20T06:00:00Z');
    const { sidecar } = await open(clock);
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    clock.advance(3 * 3600_000);
    gmail.add({ ...vercel, at: at('2026-11-20T08:00:00Z') });
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(cursorOf(sidecar).historyCapturedAt).toBe('2026-11-20T09:00:00.000Z');
    await sidecar.close();
  });
});

describe('#4 affirmative evidence, and the refund amount', () => {
  const p = (subject: string, body: string, from = 'Vercel <invoice@vercel.com>') => parseReceipt({ from, subject, date: '2026-11-05', text: body });

  it('a due invoice promising a receipt is not a receipt', () => {
    expect(p('Your invoice', 'Amount due $20.00. You will receive a receipt after payment')).toBeNull();
    expect(p('Your Vercel invoice', 'Total $20.00. A receipt will be sent once paid.')).toBeNull();
    expect(p('Invoice', 'Receipt upon payment. Total $20.00')).toBeNull();
  });

  it('a refund-policy footer does not turn a paid receipt into a refund', () => {
    expect(p('Your Vercel receipt', 'Amount paid $20.00\nRefund policy: the refund amount will be credited to your original payment method')).toMatchObject({ kind: 'charge', amount: 20 });
    expect(p('Your Vercel receipt', 'Amount paid $20.00. If you request a refund, refunds are processed in 5 days.')).toMatchObject({ kind: 'charge', amount: 20 });
  });

  it('a refund is for the amount next to the refund phrase', () => {
    expect(p('Your Vercel refund', 'Original payment: $100.00. Refund issued: $10.00')).toMatchObject({ kind: 'refund', amount: 10, currency: 'USD' });
    expect(p('Your Vercel refund', 'We have refunded $7.50 of your $20.00 payment.')).toMatchObject({ kind: 'refund', amount: 7.5 });
  });
});

describe('#5 Gmail re-read identity and write ordering', () => {
  function onQuery(n: number, mutate: () => void) {
    let reads = 0;
    krnl.intercept = (action, args) => {
      if (action === 'db_query' && args.database === 'db_subscriptions' && ++reads === n) mutate();
      return undefined;
    };
  }

  it('never matches by Name a row keyed to another vendor', async () => {
    expect(matchSubscription([{ id: 'x', Name: 'Vercel', 'Sync key': 'sub:linear' }], { vendor: 'Vercel', vendorSlug: 'vercel' }, {})).toBeNull();
    expect(matchSubscription([{ id: 'x', Name: 'Vercel', 'Sync key': 'sub:zeit' }], { vendor: 'Vercel', vendorSlug: 'vercel' }, { vercel: ['Zeit'] })).toMatchObject({ row: { id: 'x' } });
    gmail.add(vercel);
    const row = krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:linear' });
    const { sidecar } = await open(new ManualClock('2026-11-20T06:00:00Z'));
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(krnl.rows('expenses')).toEqual([]);
    expect(updates()).toEqual([]);
    expect(row.values).toEqual({ Name: 'Vercel', 'Sync key': 'sub:linear' });
    await sidecar.close();
  });

  it('a row rekeyed to another vendor before the write writes neither sink', async () => {
    gmail.add(vercel);
    const row = krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel' });
    onQuery(2, () => (row.values['Sync key'] = 'sub:linear'));
    const { sidecar } = await open(new ManualClock('2026-11-20T06:00:00Z'));
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(krnl.rows('expenses')).toEqual([]);
    expect(updates()).toEqual([]);
    expect(alerts()).toContain('changed, removed or duplicated while syncing');
    await sidecar.close();
  });

  it('a duplicate key appearing before the write writes neither sink', async () => {
    gmail.add(vercel);
    krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel' });
    onQuery(2, () => krnl.seed('subscriptions', { Name: 'Vercel team', 'Sync key': 'sub:vercel' }));
    const { sidecar } = await open(new ManualClock('2026-11-20T06:00:00Z'));
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(krnl.rows('expenses')).toEqual([]);
    expect(updates()).toEqual([]);
    expect(alerts()).toContain('changed, removed or duplicated while syncing');
    await sidecar.close();
  });

  it('expenses are written only after validation, and the update carries a precondition krnl-serve checks', async () => {
    gmail.add(vercel);
    const row = krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel' });
    // A concurrent edit after the re-check, landing just before the update: krnl-serve refuses it
    // (conflict), the row is read again, and the newer Last charged wins: nothing is written.
    let edited = false;
    krnl.intercept = (action) => {
      if (action === 'db_rows_update' && !edited) {
        edited = true;
        row.values['Last charged'] = '2026-11-10';
      }
      return undefined;
    };
    const { sidecar, logs } = await open(new ManualClock('2026-11-20T06:00:00Z'));
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    const order = krnl.calls.map((c) => `${c.action}:${c.args.database}`);
    const subQueries = order.flatMap((o, i) => (o === 'db_query:db_subscriptions' ? [i] : []));
    // Plan (read 1), validate (read 2), the expenses write, the refused update, and the re-read (3).
    expect(subQueries).toHaveLength(3);
    const expenses = order.findIndex((o) => /^db_rows_(add|upsert|update):db_expenses$/.test(o));
    expect(expenses).toBeGreaterThan(subQueries[1]!);
    expect(expenses).toBeLessThan(subQueries[2]!);
    expect(krnl.rows('expenses')).toHaveLength(1);
    expect(updates()).toHaveLength(1);
    expect(updates()[0]!.args.edits).toEqual([expect.objectContaining({ expect: { prop_sync_key: 'sub:vercel', title: 'Vercel', prop_last_charged: null, prop_status: null, prop_decision: null, prop_billing: null } })]);
    expect(row.values['Last charged']).toBe('2026-11-10');
    expect(logs.join('\n')).toContain('Skipped subscription updates that no longer hold');
    await sidecar.close();
  });

  it('a conflict on an update that still holds is read again and written once more, with the new precondition', async () => {
    gmail.add(vercel);
    const row = krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', Notes: 'x' });
    let edited = false;
    krnl.intercept = (action) => {
      if (action === 'db_rows_update' && !edited) {
        edited = true;
        // An older Last charged lands meanwhile: the receipt is still newer.
        row.values['Last charged'] = '2026-10-01';
      }
      return undefined;
    };
    const { sidecar } = await open(new ManualClock('2026-11-20T06:00:00Z'));
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(updates()).toHaveLength(2);
    expect((updates()[1]!.args.edits as Array<{ expect: Record<string, unknown> }>)[0]!.expect).toMatchObject({ prop_last_charged: '2026-10-01' });
    expect(row.values['Last charged']).toBe('2026-11-03');
    await sidecar.close();
  });

  it('a row that keeps changing is tried twice in all, then skipped and logged (no endless retry)', async () => {
    gmail.add(vercel);
    const row = krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel' });
    let n = 0;
    krnl.intercept = (action) => {
      if (action === 'db_rows_update') row.values['Last charged'] = `2026-10-0${++n}`;
      return undefined;
    };
    const { sidecar, logs } = await open(new ManualClock('2026-11-20T06:00:00Z'));
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(updates()).toHaveLength(2);
    expect(row.values['Last charged']).toBe('2026-10-02');
    expect(krnl.rows('expenses')).toHaveLength(1);
    expect(logs.join('\n')).toContain('kept changing while syncing');
    await sidecar.close();
  });
});

// Sign-off Round 2 P1-2: Status and Decision are part of the precondition, so a person cancelling the
// subscription after Gmail's last read refuses the write; read again, the cancelled row is dropped.
describe('sign-off R2: a cancellation after the final read', () => {
  for (const [column, value] of [
    ['Status', 'Cancelled'],
    ['Decision', 'Cancel'],
  ] as const) {
    it(`${column} set to ${value} between the read and db_rows_update: conflict, nothing written, then dropped as cancelled`, async () => {
      gmail.add(vercel);
      const row = krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', Status: 'Active', Amount: 18 });
      let cancelled = false;
      krnl.intercept = (action) => {
        if (action === 'db_rows_update' && !cancelled) {
          cancelled = true;
          row.values[column] = value;
        }
        return undefined;
      };
      const { sidecar, logs } = await open(new ManualClock('2026-11-20T06:00:00Z'));
      expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
      // One update, refused: its precondition held Status and Decision as read.
      expect(updates()).toHaveLength(1);
      expect((updates()[0]!.args.edits as Array<{ expect: Record<string, unknown> }>)[0]!.expect).toMatchObject({ prop_status: 'Active', prop_decision: null });
      expect(row.values).toMatchObject({ Amount: 18, [column]: value });
      expect(row.values).not.toHaveProperty('Last charged');
      expect(row.values).not.toHaveProperty('Renews on');
      expect(logs.join('\n')).toContain('Skipped subscription updates that no longer hold');
      expect(logs.join('\n')).toContain('cancelled');
      await sidecar.close();
    });
  }
});

describe('#6 Authentication-Results tokenizer', () => {
  it('a quoted value never splits into results', () => {
    expect(authenticated(['mx.google.com; dkim=fail header.b="foo; dkim=pass dmarc=pass"'], 'vercel.com')).toBe(false);
    expect(authenticated(['mx.google.com; dkim=fail header.b="foo; dkim=pass header.d=vercel.com; dmarc=pass header.from=vercel.com"'], 'vercel.com')).toBe(false);
    expect(parseAuthResults('mx.google.com; dkim=fail header.b="foo; dkim=pass dmarc=pass"')).toEqual({
      authservId: 'mx.google.com',
      results: [{ method: 'dkim', result: 'fail', props: { 'header.b': 'foo; dkim=pass dmarc=pass' } }],
    });
  });

  it('comments (nested, with escapes) are dropped; unclosed quotes or comments fail closed', () => {
    expect(authenticated(['mx.google.com; dkim=fail (x \\) ; dmarc=pass header.from=vercel.com) header.d=vercel.com'], 'vercel.com')).toBe(false);
    expect(authenticated(['mx.google.com; dmarc=pass (p=reject (nested)) header.from=vercel.com'], 'vercel.com')).toBe(true);
    expect(tokenizeAuthResults('mx.google.com; dkim=pass header.b="abc')).toBeNull();
    expect(tokenizeAuthResults('mx.google.com; dkim=pass (comment')).toBeNull();
    expect(tokenizeAuthResults('mx.google.com; dkim=pass) header.d=x.com')).toBeNull();
    expect(authenticated(['mx.google.com; dmarc=pass header.from=vercel.com; x="'], 'vercel.com')).toBe(false);
  });
});

describe('#11 lakh and crore before a suffix currency', () => {
  it('reads 1.5 lakh INR and 2 crore ₹', () => {
    expect(findAmounts('Paid 1.5 lakh INR')).toMatchObject([{ amount: 150000, currency: 'INR' }]);
    expect(findAmounts('Total 2 crore ₹')).toMatchObject([{ amount: 20000000, currency: 'INR' }]);
    expect(findAmounts('Total 500 INR')).toMatchObject([{ amount: 500, currency: 'INR' }]);
  });
});

// Sign-off Round 3 P1-3: Decision absent at Gmail's final read (so expected empty and left out of `expect`),
// then added and set to Cancel before the write. The update carries the schema's hash: krnl-serve refuses it
// (409, nothing written), the schema is read again, and the read again drops the subscription as cancelled.
describe('sign-off R3: Decision added and set to Cancel after the final read', () => {
  it('schema_hash refuses the update, nothing written; read again, the cancelled row is skipped', async () => {
    gmail.add(vercel);
    const db = krnl.databases.get(krnl.idOf('subscriptions')!)!;
    db.properties = db.properties.filter((x) => x.name !== 'Decision');
    const row = krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', Status: 'Active', Amount: 18 });
    let cancelled = false;
    krnl.intercept = (action) => {
      if (action === 'db_rows_update' && !cancelled) {
        cancelled = true;
        db.properties.push({ id: 'p_decision_again', name: 'Decision', type: 'text' });
        row.values.Decision = 'Cancel';
      }
      return undefined;
    };
    const { sidecar, logs } = await open(new ManualClock('2026-11-20T06:00:00Z'));
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(updates()).toHaveLength(1);
    const sent = updates()[0]!.args;
    expect(sent).toMatchObject({ by_id: true, schema_hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((sent.edits as Array<{ expect: Record<string, unknown> }>)[0]!.expect).not.toHaveProperty('Decision');
    expect(row.values).toMatchObject({ Amount: 18, Decision: 'Cancel' });
    expect(row.values).not.toHaveProperty('Last charged');
    expect(row.values).not.toHaveProperty('Renews on');
    // The schema was read again after the conflict: the read again saw Decision.
    const schemaReads = krnl.calls.map((c) => c.action).lastIndexOf('db_schema');
    expect(schemaReads).toBeGreaterThan(krnl.calls.findIndex((c) => c.action === 'db_rows_update'));
    expect(logs.join('\n')).toContain('Skipped subscription updates that no longer hold');
    expect(logs.join('\n')).toContain('cancelled');
    await sidecar.close();
  });
});
