// Regression tests for the Round 1 review of the gmail connector (findings 1-5 and 12).

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authenticated, hashId, matchSubscription, parseAuthResults, parseGmailConfig, stillValid, type GmailCursor } from '../src/connectors/gmail.js';
import { findAmounts, parseReceipt } from '../src/connectors/gmail-parsers.js';
import { fakeGmail, fakeToken, upstreamFetch, type FakeGmail, type Mail } from './helpers/fake-apis.js';
import { alertKeysIn, messageFor, startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { ManualClock, openSidecar, seedVault, tempDir } from './helpers/setup.js';

const at = (iso: string) => Date.parse(iso);
const GOOGLE = { 'gmail/client_id': 'client-1234.apps.googleusercontent.com', 'gmail/client_secret': 'GOCSPX-gmail-secret-0001', 'gmail/refresh_token': '1//gmail-refresh-token-0001' };
const PASS = (d: string) => `mx.google.com; dkim=pass header.i=@${d} header.s=s1; spf=pass smtp.mailfrom=${d}; dmarc=pass (p=REJECT) header.from=${d}`;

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
const reads = (calls: { url: URL }[], format: string) =>
  calls.filter((c) => /\/messages\/[A-Za-z0-9]+$/.test(c.url.pathname) && c.url.searchParams.get('format') === format).map((c) => c.url.pathname.split('/').at(-1)!);
const cursorOf = (sidecar: { state: { getCursor<T>(c: string, s: string, k: string): T | undefined } }) => sidecar.state.getCursor<GmailCursor>('gmail', 'receipts', 'default')!;

describe('#1 Authentication-Results: only the topmost header, only Gmail, parsed structurally', () => {
  it('rejects a failing topmost header even when a lower one passes', () => {
    expect(authenticated([PASS('vercel.com')], 'vercel.com')).toBe(true);
    expect(authenticated(['mx.google.com; dkim=fail header.d=vercel.com; dmarc=fail header.from=vercel.com', PASS('vercel.com')], 'vercel.com')).toBe(false);
    expect(authenticated(['mx.google.com; dkim=none; dmarc=none', PASS('vercel.com')], 'vercel.com')).toBe(false);
  });

  it('accepts only the exact authserv-id mx.google.com, never a prefix', () => {
    for (const id of ['mx.google.com.evil.com', 'mx.google.community', 'mx.google.comx', 'evil.mx.google.com', 'MX.GOOGLE.COM.attacker.test']) {
      expect(authenticated([`${id}; dmarc=pass header.from=vercel.com; dkim=pass header.d=vercel.com`], 'vercel.com'), id).toBe(false);
    }
    expect(authenticated(['mx.google.com 1; dmarc=pass header.from=vercel.com'], 'vercel.com')).toBe(true);
    expect(authenticated(['MX.Google.com; DMARC=pass header.from=vercel.com'], 'vercel.com')).toBe(true);
    expect(authenticated(['mx.google.com extra; dmarc=pass header.from=vercel.com'], 'vercel.com')).toBe(false);
  });

  it('ignores verdicts hidden in comments, and needs alignment', () => {
    expect(authenticated(['mx.google.com (dmarc=pass header.from=vercel.com); dmarc=fail header.from=vercel.com'], 'vercel.com')).toBe(false);
    expect(authenticated(['mx.google.com; dmarc=fail (dmarc=pass header.from=vercel.com) header.from=vercel.com'], 'vercel.com')).toBe(false);
    expect(authenticated(['mx.google.com; dkim=fail (nested (dkim=pass header.d=vercel.com)) header.d=vercel.com'], 'vercel.com')).toBe(false);
    expect(authenticated(['mx.google.com; dkim=pass header.d=evil.com; dmarc=pass header.from=evil.com'], 'vercel.com')).toBe(false);
    expect(authenticated(['mx.google.com; dkim=pass header.i=@mail.vercel.com'], 'vercel.com')).toBe(true);
    expect(parseAuthResults('mx.google.com; dkim=pass (good sig) header.i=@a.com header.s="s1"')).toEqual({
      authservId: 'mx.google.com',
      results: [{ method: 'dkim', result: 'pass', props: { 'header.i': '@a.com', 'header.s': 's1' } }],
    });
  });

  it('end to end: a message whose topmost header fails is never read in full, nor recorded', async () => {
    krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel' });
    gmail.add({ ...vercel, id: 'v2spoof', auth: ['mx.google.com; dmarc=fail header.from=vercel.com', PASS('vercel.com')] });
    gmail.add({ ...vercel, id: 'v3evil', auth: 'mx.google.com.evil.com; dmarc=pass header.from=vercel.com' });
    const { sidecar, calls } = await open(new ManualClock('2026-11-20T06:00:00Z'));
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(reads(calls, 'full')).toEqual([]);
    expect(krnl.rows('expenses')).toEqual([]);
    await sidecar.close();
  });
});

describe('#2 trusted vendor bindings', () => {
  const linear: Mail = {
    id: 'l1linear',
    from: 'Linear Orbit <invoice+statements+acct_1Lin@stripe.com>',
    subject: 'Your receipt from Linear Orbit #2873-5531',
    at: at('2026-11-05T10:00:00Z'),
    plain: 'Receipt #2873-5531\nAmount paid $10.00\nLinear Standard - monthly',
  };
  const hetzner: Mail = {
    id: 'h1hetzner',
    from: 'Hetzner Online GmbH <billing@hetzner.com>',
    subject: 'Hetzner Online GmbH - Invoice R0021234567',
    at: at('2026-11-06T10:00:00Z'),
    plain: 'Your invoice. Monthly server CX22.\nTotal amount 12,50 €\nThe amount has been charged to your credit card.',
  };
  const lookalike: Mail = { id: 'd1display', from: 'Vercel <billing@vercel-billing.example>', subject: 'Your Vercel receipt', at: at('2026-11-07T10:00:00Z'), plain: 'Amount paid $20.00 for Vercel Pro, monthly' };

  it('a custom roster vendor at minConfidence 0.5 is alert-only from a shared host, a display name or an unbound domain', async () => {
    krnl.seed('subscriptions', { Name: 'Linear', 'Sync key': 'sub:linear-orbit' });
    krnl.seed('subscriptions', { Name: 'Hetzner Online GmbH', 'Sync key': 'sub:hetzner-online-gmbh' });
    krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel' });
    for (const m of [linear, hetzner, lookalike]) gmail.add(m);
    const { sidecar } = await open(new ManualClock('2026-11-20T06:00:00Z'), { minConfidence: 0.5, alertFloor: 0.1, senders: ['hetzner.com', 'vercel-billing.example'] });
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(krnl.rows('expenses')).toEqual([]);
    expect(krnl.calls.filter((c) => c.action === 'db_rows_update')).toEqual([]);
    expect(krnl.rows('subscriptions').every((r) => !('Last charged' in r.values))).toBe(true);
    const expected = [hashId('l1linear', 16), hashId('h1hetzner', 16), hashId('d1display', 16)].map((h) => `untracked:${h}`).sort();
    expect(alertKeysIn(krnl.messages, expected)).toEqual(expected);
    expect(krnl.messages).toHaveLength(3);
    for (const m of krnl.messages) expect(m.text).toContain('not bound to a vendor');
    await sidecar.close();
  });

  it('an explicit binding (exact address on a shared host, or an own domain) lets the receipt write', async () => {
    const roster = [krnl.seed('subscriptions', { Name: 'Linear', 'Sync key': 'sub:linear' }), krnl.seed('subscriptions', { Name: 'Hetzner', 'Sync key': 'sub:hetzner' })];
    for (const m of [linear, hetzner, { ...lookalike, id: 'd2display', from: 'Hetzner <billing@vercel-billing.example>' }]) gmail.add(m);
    const vendors = { linear: { name: 'Linear', senders: ['invoice+statements+acct_1lin@stripe.com'] }, hetzner: { name: 'Hetzner', domains: ['hetzner.com'] } };
    const { sidecar } = await open(new ManualClock('2026-11-20T06:00:00Z'), { minConfidence: 0.5, vendors, senders: ['vercel-billing.example'] });
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(krnl.rows('expenses').map((r) => r.values['Sync key']).sort()).toEqual(
      [`led:gmail:hetzner:2026-11-06:${hashId('h1hetzner', 12)}`, `led:gmail:linear:2026-11-05:${hashId('l1linear', 12)}`].sort(),
    );
    expect(roster.map((r) => r.values['Last charged'])).toEqual(['2026-11-05', '2026-11-06']);
    // The display name "Hetzner" on an unbound domain still writes nothing.
    expect(krnl.messages).toHaveLength(1);
    expect(messageFor(krnl.messages, `untracked:${hashId('d2display', 16)}`)).toBeDefined();
    await sidecar.close();
  });

  it('refuses a domain binding to a shared billing host, and accepts minConfidence', () => {
    expect(() => parseGmailConfig({ vendors: { acme: { domains: ['stripe.com'] } } })).toThrow('sends mail for many merchants');
    expect(() => parseGmailConfig({ vendors: { acme: { domains: ['mail.paddle.com'] } } })).toThrow('sends mail for many merchants');
    expect(() => parseGmailConfig({ vendors: { acme: {} } })).toThrow('needs domains or senders');
    expect(() => parseGmailConfig({ vendors: { acme: { senders: ['stripe.com'] } } })).toThrow('email addresses');
    const cfg = parseGmailConfig({ minConfidence: 0.5, vendors: { acme: { senders: ['invoice+statements+acct_9@stripe.com'] }, hz: { name: 'Hetzner', domains: ['hetzner.com'] } } });
    expect(cfg.threshold).toBe(0.5);
    expect(cfg.senders).toEqual(expect.arrayContaining(['hetzner.com', 'invoice+statements+acct_9@stripe.com']));
    expect(() => parseGmailConfig({ minConfidence: 0.5, threshold: 0.6 })).toThrow('not both');
  });

  it('the parser marks only a Tier A vendor on its own domain as verified', () => {
    const p = (from: string, subject: string, text: string) => parseReceipt({ from, subject, date: '2026-11-05', text });
    expect(p('Vercel <invoice@vercel.com>', 'Your Vercel receipt', 'Amount paid $20.00')?.verifiedVendor).toBe(true);
    expect(p('Vercel <invoice+statements@stripe.com>', 'Your receipt from Vercel #1234-5678', 'Amount paid $20.00')?.verifiedVendor).toBe(false);
    expect(p('Vercel <billing@lookalike.example>', 'Your receipt', 'Amount paid $20.00')?.verifiedVendor).toBe(false);
  });
});

describe('#3 resumable backlog: capped runs visit everything before the watermark moves', () => {
  it('a capped search (maxPages 1, two pages) visits every message, then sets the history id', async () => {
    for (let i = 0; i < 150; i++) gmail.add({ id: `s${i}`, from: 'Fly <billing@fly.io>', subject: 'Your invoice', at: at('2026-11-10T10:00:00Z') + i, plain: 'hello' });
    const clock = new ManualClock('2026-11-20T06:00:00Z');
    const { sidecar, calls } = await open(clock, { senders: ['fly.io'], maxPages: 1 });
    const target = String(gmail.historyId);
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    const c1 = cursorOf(sidecar);
    expect(c1.historyId).toBeUndefined();
    expect(c1.pendingSearch).toMatchObject({ pageToken: '100', pendingIds: [], targetHistoryId: target });
    expect(new Set(reads(calls, 'metadata')).size).toBe(100);
    // Mail arriving meanwhile is the next history read's, not this search's.
    gmail.add({ id: 'late1', from: 'Someone <a@unlisted.example>', subject: 'x', at: at('2026-11-20T06:10:00Z'), plain: 'x' });
    clock.advance(30 * 60_000);
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    const c2 = cursorOf(sidecar);
    expect(new Set(reads(calls, 'metadata'))).toEqual(new Set(Array.from({ length: 150 }, (_, i) => `s${i}`)));
    expect(c2.pendingSearch).toBeUndefined();
    expect(c2.historyId).toBe(target);
    clock.advance(30 * 60_000);
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(reads(calls, 'metadata')).toContain('late1');
    expect(gmail.queries).toHaveLength(2); // the same search, continued — never restarted
    expect(new Set(gmail.queries).size).toBe(1);
    await sidecar.close();
  });

  it('300 history messages with maxMessages 100 and dedupeWindow 100: all visited over 3 runs, then the watermark moves', async () => {
    const clock = new ManualClock('2026-11-20T06:00:00Z');
    const { sidecar, calls } = await open(clock, { maxMessages: 100, dedupeWindow: 100 });
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    const start = String(gmail.historyId);
    for (let i = 0; i < 300; i++) gmail.add({ id: `h${i}`, from: 'Someone <a@unlisted.example>', subject: 'hi', at: at('2026-11-20T06:10:00Z'), plain: 'hello' });
    const end = String(gmail.historyId);
    for (let run = 1; run <= 3; run++) {
      clock.advance(30 * 60_000);
      expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
      const c = cursorOf(sidecar);
      expect(new Set(reads(calls, 'metadata')).size, `run ${run}`).toBe(run * 100);
      expect(c.seen).toHaveLength(100);
      if (run < 3) {
        expect(c.historyId).toBe(start);
        expect(c.pendingHistory).toMatchObject({ startHistoryId: start, nextHistoryId: end });
      } else {
        expect(c.historyId).toBe(end);
        expect(c.pendingHistory).toBeUndefined();
      }
    }
    // Every message exactly once.
    const all = reads(calls, 'metadata');
    expect(all).toHaveLength(300);
    expect(new Set(all).size).toBe(300);
    await sidecar.close();
  });

  it('resumes within a partly read page, and turns an expired history backlog into a search', async () => {
    const clock = new ManualClock('2026-11-20T06:00:00Z');
    const { sidecar, calls } = await open(clock, { maxMessages: 30 });
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    for (let i = 0; i < 50; i++) gmail.add({ id: `p${i}`, from: 'Someone <a@unlisted.example>', subject: 'hi', at: at('2026-11-20T06:10:00Z'), plain: 'hello' });
    clock.advance(30 * 60_000);
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    const c1 = cursorOf(sidecar);
    expect(c1.pendingHistory!.pendingIds).toHaveLength(20);
    expect(c1.pendingHistory!.pageToken).toBeNull();
    expect(reads(calls, 'metadata')).toEqual(Array.from({ length: 30 }, (_, i) => `p${i}`));
    clock.advance(30 * 60_000);
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(reads(calls, 'metadata')).toEqual(Array.from({ length: 50 }, (_, i) => `p${i}`));
    expect(cursorOf(sidecar).pendingHistory).toBeUndefined();

    // Next: a backlog page is pending when Gmail expires the history id.
    for (let i = 0; i < 40; i++) gmail.add({ id: `q${i}`, from: 'Fly <billing@fly.io>', subject: 'Your invoice', at: at('2026-11-20T07:00:00Z'), plain: 'hello' });
    clock.advance(30 * 60_000);
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(cursorOf(sidecar).pendingHistory!.pendingIds).toHaveLength(10);
    gmail.expiredBelow = Number.MAX_SAFE_INTEGER;
    clock.advance(30 * 60_000);
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    // The pending ten were read first; the search continues the rest.
    const q = reads(calls, 'metadata').filter((id) => id.startsWith('q'));
    expect(q.slice(0, 40)).toEqual(Array.from({ length: 40 }, (_, i) => `q${i}`));
    expect(new Set(q).size).toBe(q.length);
    await sidecar.close();
  });
});

describe('#4 paid, not due', () => {
  const p = (subject: string, text: string, from = 'Vercel <invoice@vercel.com>') => parseReceipt({ from, subject, date: '2026-11-05', text });

  it('needs positive evidence that money moved', () => {
    expect(p('Your Vercel invoice INV-1', 'Amount due $20.00\nDue November 15')).toBeNull();
    expect(p('Your Vercel invoice INV-1', 'Total due $20.00. Pay this invoice.')).toBeNull();
    expect(p('Your invoice', 'You will be charged $20.00 on December 3.', 'Acme <billing@acme.example>')).toBeNull();
    expect(p('Your trial', 'Your invoice: you will not be charged $20.00 during the trial.', 'Acme <billing@acme.example>')).toBeNull();
    expect(p('Your Vercel invoice INV-1', 'Amount paid $20.00\nRefund policy: refunds available within 30 days')).toMatchObject({ kind: 'charge', amount: 20 });
    expect(p('Your Vercel receipt', 'Total $20.00\nThis plan is non-refundable.')).toMatchObject({ kind: 'charge', amount: 20 });
    expect(p('Your Vercel invoice', 'Invoice paid. Total $20.00')).toMatchObject({ kind: 'charge' });
    expect(p('Refund for your Vercel invoice', 'A refund has been issued. Refund amount $5.00')).toMatchObject({ kind: 'refund', amount: 5 });
    expect(p('Vercel credit memo', 'Credit memo CM-0001: amount refunded $5.00')).toMatchObject({ kind: 'refund', amount: 5 });
  });

  it('end to end: an "Amount due" invoice never moves Last charged nor writes an expense', async () => {
    const row = krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', 'Last charged': '2026-10-03' });
    gmail.add({ id: 'due1', from: 'Vercel <invoice@vercel.com>', subject: 'Your Vercel invoice INV-2026-1101', at: at('2026-11-01T10:00:00Z'), plain: 'Pro plan - monthly\nAmount due $20.00\nDue date: November 15' });
    const { sidecar } = await open(new ManualClock('2026-11-20T06:00:00Z'));
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(krnl.rows('expenses')).toEqual([]);
    expect(row.values['Last charged']).toBe('2026-10-03');
    expect(krnl.calls.filter((c) => c.action === 'db_rows_update' || c.action === 'db_rows_add')).toEqual([]);
    await sidecar.close();
  });
});

describe('#5 update-only subscription writes, by row id, re-verified', () => {
  /** Changes the roster just before the connector's second read of it (the re-check before writing). */
  function onRecheck(mutate: () => void) {
    let reads = 0;
    krnl.intercept = (action, args) => {
      if (action === 'db_query' && args.database === 'db_subscriptions' && ++reads === 2) mutate();
      return undefined;
    };
  }

  it('a row deleted meanwhile is never recreated (before the re-check, or after it)', async () => {
    gmail.add(vercel);
    const row = krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel' });
    onRecheck(() => krnl.rows('subscriptions').splice(0, 1));
    const { sidecar } = await open(new ManualClock('2026-11-20T06:00:00Z'));
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(krnl.rows('subscriptions')).toEqual([]);
    expect(krnl.calls.filter((c) => c.action === 'db_rows_update')).toEqual([]);
    expect(krnl.calls.filter((c) => c.action === 'db_rows_add' && c.args.database === 'db_subscriptions')).toEqual([]);

    // Deleted after the re-check, right before the write: krnl-serve answers not_found; still not recreated.
    gmail.add({ ...vercel, id: 'v9later', at: at('2026-11-20T05:00:00Z') });
    krnl.rows('subscriptions').push(row);
    krnl.intercept = (action) => {
      if (action === 'db_rows_update') krnl.rows('subscriptions').splice(0, 1);
      return undefined;
    };
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(krnl.calls.filter((c) => c.action === 'db_rows_update')).toHaveLength(1);
    expect(krnl.rows('subscriptions')).toEqual([]);
    expect(krnl.calls.filter((c) => c.action === 'db_rows_add' && c.args.database === 'db_subscriptions')).toEqual([]);
    await sidecar.close();
  });

  it('a row rekeyed meanwhile is left alone, and no row is created under the old key', async () => {
    gmail.add(vercel);
    const row = krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel' });
    onRecheck(() => Object.assign(row.values, { Name: 'Netlify', 'Sync key': 'sub:netlify' }));
    const { sidecar } = await open(new ManualClock('2026-11-20T06:00:00Z'));
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(row.values).toEqual({ Name: 'Netlify', 'Sync key': 'sub:netlify' });
    expect(krnl.rows('subscriptions')).toHaveLength(1);
    expect(krnl.calls.filter((c) => c.action === 'db_rows_update')).toEqual([]);
    await sidecar.close();
  });

  it('duplicate canonical Sync keys are ambiguous: alert only', async () => {
    gmail.add(vercel);
    krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel' });
    krnl.seed('subscriptions', { Name: 'Vercel (team)', 'Sync key': ' SUB:Vercel ' });
    const { sidecar } = await open(new ManualClock('2026-11-20T06:00:00Z'));
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(krnl.calls.filter((c) => c.action === 'db_rows_update')).toEqual([]);
    expect(krnl.rows('expenses')).toEqual([]);
    expect(krnl.messages.map((m) => m.text).join('\n')).toContain('matches 2 rows of Fixed Subscriptions');
    // The same holds when the duplicate appears only by the re-check.
    const rows = [{ id: 'a', Name: 'Vercel', 'Sync key': 'sub:vercel' }];
    const update = { id: 'a', values: { Amount: 20 }, day: '2026-11-03', vendor: 'Vercel', vendorSlug: 'vercel' };
    expect(stillValid([update], rows, {}).ok).toHaveLength(1);
    expect(stillValid([update], [...rows, { id: 'b', Name: 'Other', 'Sync key': 'sub:vercel' }], {})).toEqual({ ok: [], dropped: { ambiguous: 1 } });
    // A row keyed to another vendor is never matched by its Name (Round 2 #5).
    expect(matchSubscription([{ id: 'x', Name: 'Vercel', 'Sync key': 'sub:other' }, { id: 'y', Name: 'Netlify', 'Sync key': 'sub:other' }], { vendor: 'Vercel', vendorSlug: 'vercel' }, {})).toBeNull();
    await sidecar.close();
  });

  it('a newer Last charged written meanwhile wins', async () => {
    gmail.add(vercel);
    const row = krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', 'Last charged': '2026-10-03', Amount: 18 });
    onRecheck(() => Object.assign(row.values, { 'Last charged': '2026-11-10', Amount: 25 }));
    const { sidecar } = await open(new ManualClock('2026-11-20T06:00:00Z'));
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(row.values).toMatchObject({ 'Last charged': '2026-11-10', Amount: 25 });
    expect(krnl.calls.filter((c) => c.action === 'db_rows_update')).toEqual([]);
    // The ledger row for the receipt itself is still recorded.
    expect(krnl.rows('expenses')).toHaveLength(1);
    await sidecar.close();
  });
});

describe('#12 Indian amounts', () => {
  it('reads lakh and crore', () => {
    expect(findAmounts('Total INR 1.25 lakh')).toEqual([{ amount: 125000, currency: 'INR', index: 6, negative: false }]);
    expect(findAmounts('₹2 crore')[0]).toMatchObject({ amount: 20_000_000, currency: 'INR' });
    expect(findAmounts('Rs. 3.5 lakhs paid')[0]).toMatchObject({ amount: 350_000 });
    expect(findAmounts('INR 1.5 Cr')[0]).toMatchObject({ amount: 15_000_000 });
    expect(findAmounts('USD 12 lakeside')[0]).toMatchObject({ amount: 12 });
    expect(parseReceipt({ from: 'AcmeHost <billing@acmehost.in>', subject: 'Payment receipt', date: '2026-11-12', text: 'Thank you for your payment.\nTotal INR 1.25 lakh' })).toMatchObject({ amount: 125000, currency: 'INR' });
  });
});
