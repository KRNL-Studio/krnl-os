import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authenticated, fallbackQuery, hashId, matchSubscription, nextRenewal, parseGmailConfig, planWrites, type GmailCursor } from '../src/connectors/gmail.js';
import type { ParsedReceipt } from '../src/connectors/gmail-parsers.js';
import { fakeGmail, fakeToken, upstreamFetch, type FakeGmail, type Mail } from './helpers/fake-apis.js';
import { alertKeysIn, messageFor, startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { ManualClock, openSidecar, seedVault, tempDir } from './helpers/setup.js';

const at = (iso: string) => Date.parse(iso);
const GOOGLE = { 'gmail/client_id': 'client-1234.apps.googleusercontent.com', 'gmail/client_secret': 'GOCSPX-gmail-secret-0001', 'gmail/refresh_token': '1//gmail-refresh-token-0001' };

const vercelNov: Mail = {
  id: 'm1vercel',
  from: 'Vercel Inc. <invoice@vercel.com>',
  subject: 'Your Vercel invoice for November 2026 is ready',
  at: at('2026-11-03T10:00:00Z'),
  html: '<table><tr><td>Pro plan - monthly</td></tr><tr><td>Amount paid</td><td>$20.00</td></tr><tr><td>Invoice number: 4F2A1B3C-0007</td></tr></table>',
};
const githubNov: Mail = { id: 'm2github', from: 'GitHub <noreply@github.com>', subject: '[GitHub] Payment Receipt for acme-org', at: at('2026-11-04T10:00:00Z'), plain: 'Item: GitHub Team, billed monthly\nTotal: $20.00 USD' };
const linearNov: Mail = {
  id: 'm3linear',
  from: '"Linear Orbit, Inc." <invoice+statements@stripe.com>',
  subject: 'Your receipt from Linear Orbit, Inc. #2873-5531',
  at: at('2026-11-05T10:00:00Z'),
  plain: 'Receipt #2873-5531\nAmount paid $10.00\nLinear Standard - monthly',
};
const spoofed: Mail = { ...vercelNov, id: 'm4spoof', at: at('2026-11-06T10:00:00Z'), subject: 'Your Vercel invoice', auth: 'mx.google.com; dkim=fail header.i=@vercel.com; dmarc=fail header.from=vercel.com' };
const forgedHeader: Mail = { ...vercelNov, id: 'm5forged', at: at('2026-11-06T11:00:00Z'), auth: 'attacker.example; dkim=pass header.i=@vercel.com; dmarc=pass header.from=vercel.com' };
const marketing: Mail = { id: 'm6promo', from: 'Vercel <hello@vercel.com>', subject: 'Vercel Ship 2026: join us live', at: at('2026-11-07T10:00:00Z'), html: '<p>Register now for 20% off: $299.</p>' };
const flyCredit: Mail = { id: 'm7fly', from: 'Fly.io <billing@fly.io>', subject: 'Credit note CN-2026-0042', at: at('2026-11-08T10:00:00Z'), plain: 'A credit of $12.50 has been applied.' };
const spam: Mail = { ...vercelNov, id: 'm8spam', labels: ['SPAM'], at: at('2026-11-08T12:00:00Z') };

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
  const token = fakeToken();
  const up = upstreamFetch({ token, gmail });
  const h = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { gmail: { config: { senders: ['fly.io'], ...config } } }, egressFetch: up.fetch });
  return { ...h, token, calls: up.calls };
}

const messageGets = (calls: { url: URL }[]) => calls.filter((c) => /\/messages\/[A-Za-z0-9]+$/.test(c.url.pathname) && c.url.searchParams.get('format') === 'full').map((c) => c.url.pathname.split('/').at(-1));
const subs = () => Object.fromEntries(krnl.rows('subscriptions').map((r) => [String(r.values.Name), r.values]));

describe('gmail receipts stream', () => {
  it('cold-starts with the fallback search, records matched receipts and alerts the rest', async () => {
    krnl.seed('subscriptions', {
      Name: 'Vercel',
      'Sync key': 'sub:vercel',
      Owner: 'rohit',
      Decision: 'Keep',
      'Hard cap': 5000,
      Notes: 'Team plan, ask before upgrading',
      'Last charged': '2026-10-03',
      Amount: 20,
      Currency: 'USD',
    });
    const manual = krnl.seed('subscriptions', { Name: 'GitHub Team', Owner: 'rohit', Notes: 'manual row' });
    for (const m of [vercelNov, githubNov, linearNov, spoofed, forgedHeader, marketing, flyCredit, spam]) gmail.add(m);
    const clock = new ManualClock('2026-11-20T06:00:00Z');
    const { sidecar, calls, token } = await open(clock);
    const r = await sidecar.runStream('gmail', 'receipts');
    expect(r).toMatchObject({ ok: true });

    expect(gmail.queries).toEqual([fallbackQuery(parseGmailConfig({ senders: ['fly.io'] }).senders, at('2026-10-21T06:00:00Z'))]);
    expect(gmail.queries[0]).toMatch(/^from:\(vercel\.com OR github\.com OR .* OR fly\.io\) \(receipt OR invoice OR renewal OR overage\) after:\d+$/);
    // Only authenticated mail from allowed senders is read in full; spam and spoofs never are.
    expect(messageGets(calls).sort()).toEqual(['m1vercel', 'm2github', 'm3linear', 'm6promo', 'm7fly'].sort());
    expect(token.issued).toHaveLength(1);
    expect(calls.filter((c) => c.url.hostname === 'gmail.googleapis.com').every((c) => c.auth === 'Bearer ya29.fake-access-token-1')).toBe(true);

    const ledger = krnl.rows('expenses').map((r) => r.values);
    expect(ledger).toHaveLength(2);
    expect(ledger).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ 'Sync key': `led:gmail:vercel:2026-11-03:${hashId('m1vercel', 12)}`, Amount: 20, Currency: 'USD', Provider: 'Vercel', Invoice: '4F2A1B3C-0007', Source: 'gmail' }),
        expect.objectContaining({ 'Sync key': `led:gmail:github:2026-11-04:${hashId('m2github', 12)}`, Amount: 20, Provider: 'GitHub' }),
      ]),
    );
    // The Sync-keyed row is updated in place; what people own is untouched.
    expect(krnl.rows('subscriptions')).toHaveLength(2);
    expect(subs().Vercel).toEqual({
      Name: 'Vercel',
      'Sync key': 'sub:vercel',
      Owner: 'rohit',
      Decision: 'Keep',
      'Hard cap': 5000,
      Notes: 'Team plan, ask before upgrading',
      'Last charged': '2026-11-03',
      Amount: 20,
      Currency: 'USD',
      'Renews on': '2026-12-03',
      Billing: 'Monthly',
    });
    // Round 1 #5: a manual row without a Sync key is updated in place, by its row id.
    expect(subs()['GitHub Team']).toEqual({ Name: 'GitHub Team', Owner: 'rohit', Notes: 'manual row', 'Last charged': '2026-11-04', Amount: 20, Currency: 'USD', 'Renews on': '2026-12-04', Billing: 'Monthly' });
    expect(krnl.calls.filter((c) => c.action === 'db_rows_add' && c.args.database === 'db_subscriptions')).toEqual([]);
    const updates = krnl.calls.filter((c) => c.action === 'db_rows_update');
    expect(updates.map((c) => (c.args.edits as Array<{ id: string }>)[0]!.id).sort()).toEqual([krnl.rows('subscriptions')[0]!.id, manual.id].sort());
    for (const c of updates) {
      for (const e of c.args.edits as Array<{ values: Record<string, unknown> }>) for (const col of ['Owner', 'Decision', 'Hard cap', 'Notes', 'Name', 'Sync key']) expect(e.values).not.toHaveProperty(col);
    }

    const keys = [`untracked:${hashId('m3linear', 16)}`, `untracked:${hashId('m7fly', 16)}`].sort();
    expect(krnl.messages).toHaveLength(2);
    expect(alertKeysIn(krnl.messages, keys)).toEqual(keys);
    const alerts = Object.fromEntries(keys.map((k) => [k, messageFor(krnl.messages, k)!.text]));
    // Round 1 #2: neither a Stripe-hosted merchant name nor an unbound sender can target the roster.
    expect(alerts[`untracked:${hashId('m3linear', 16)}`]).toContain('Linear Orbit (stripe.com) on 2026-11-05 for $10.00 comes from a sender (stripe.com) that is not bound to a vendor');
    expect(alerts[`untracked:${hashId('m7fly', 16)}`]).toContain('not bound to a vendor');

    // state.db holds hashes and a history id: no address, subject, or body text.
    const cursor = sidecar.state.getCursor<{ historyId: string; seen: string[]; lastSyncedAt: string }>('gmail', 'receipts', 'default')!;
    expect(cursor.historyId).toBe(String(gmail.historyId));
    expect(cursor.seen).toHaveLength(8);
    expect(cursor.seen.every((h) => /^[0-9a-f]{24}$/.test(h))).toBe(true);
    await sidecar.close();
    const db = readFileSync(join(tmp.dir, 'connectors', 'ws_test', 'state.db')).toString('latin1');
    for (const s of ['vercel.com', 'invoice@', 'Payment Receipt', 'Linear', 'm1vercel', '4F2A1B3C', 'Amount paid', 'Fly.io']) expect(db).not.toContain(s);
  });

  it('continues from the history id, never moves Last charged back, and never reads a message twice', async () => {
    krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', 'Last charged': '2026-10-03' });
    krnl.seed('subscriptions', { Name: 'Anthropic API', 'Sync key': 'sub:anthropic', Owner: 'rohit' });
    gmail.add(vercelNov);
    const clock = new ManualClock('2026-11-20T06:00:00Z');
    const { sidecar, calls } = await open(clock);
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    const start = String(gmail.historyId);

    // An older Vercel receipt shows up late, and a new Anthropic one arrives.
    gmail.add({ ...vercelNov, id: 'm9vercelOct', at: at('2026-10-03T10:00:00Z'), html: '<p>Amount paid $18.00 (monthly)</p><p>Invoice number: 4F2A1B3C-0006</p>' });
    gmail.add({ id: 'm10anthropic', from: '"Anthropic, PBC" <invoice+statements@mail.anthropic.com>', subject: 'Your receipt from Anthropic, PBC #2201-4455', at: at('2026-11-20T05:00:00Z'), plain: 'Amount paid $50.00\nClaude API credits' });
    clock.advance(30 * 60_000);
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(gmail.queries).toHaveLength(1); // no second search: history only
    const history = calls.filter((c) => c.url.pathname.endsWith('/history'));
    expect(history).toHaveLength(1);
    expect(history[0]!.url.searchParams.get('startHistoryId')).toBe(start);
    expect(history[0]!.url.searchParams.get('historyTypes')).toBe('messageAdded');

    expect(subs().Vercel).toMatchObject({ 'Last charged': '2026-11-03', Amount: 20, 'Renews on': '2026-12-03' });
    expect(subs()['Anthropic API']).toMatchObject({ 'Last charged': '2026-11-20', Amount: 50, Currency: 'USD', Owner: 'rohit' });
    expect(subs()['Anthropic API']).not.toHaveProperty('Renews on'); // no cycle in the receipt
    expect(krnl.rows('expenses').map((r) => r.values['Sync key']).sort()).toEqual(
      [`led:gmail:anthropic:2026-11-20:${hashId('m10anthropic', 12)}`, `led:gmail:vercel:2026-10-03:${hashId('m9vercelOct', 12)}`, `led:gmail:vercel:2026-11-03:${hashId('m1vercel', 12)}`].sort(),
    );

    // Gmail expires the history id: the run searches from the last sync minus 2 days, and skips what it has seen.
    gmail.expiredBelow = Number.MAX_SAFE_INTEGER;
    clock.advance(30 * 60_000);
    const before = messageGets(calls).length;
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    expect(gmail.queries).toHaveLength(2);
    expect(gmail.queries[1]).toContain(`after:${Math.floor((at('2026-11-20T06:30:00Z') - 2 * 86_400_000) / 1000)}`);
    expect(messageGets(calls).length).toBe(before);
    expect(messageGets(calls).filter((id) => id === 'm1vercel')).toHaveLength(1);
    await sidecar.close();
  });

  it('pages history within its cap and continues next run', async () => {
    const clock = new ManualClock('2026-11-20T06:00:00Z');
    const { sidecar, calls } = await open(clock, { maxPages: 1 });
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    const start = String(gmail.historyId);
    for (let i = 0; i < 150; i++) gmail.add({ id: `n${i}`, from: 'Someone <a@unlisted.example>', subject: 'hi', at: at('2026-11-20T06:10:00Z'), plain: 'hello' });
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    const c1 = sidecar.state.getCursor<GmailCursor>('gmail', 'receipts', 'default')!;
    expect(c1.pendingHistory).toMatchObject({ startHistoryId: start, pageToken: '100', pendingIds: [] });
    expect(c1.historyId).toBe(start);
    expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
    const c2 = sidecar.state.getCursor<GmailCursor>('gmail', 'receipts', 'default')!;
    expect(c2.pendingHistory).toBeUndefined();
    expect(c2.historyId).toBe(String(gmail.historyId));
    expect(c2.seen).toHaveLength(150);
    // Unlisted senders are only ever read as metadata.
    expect(messageGets(calls)).toEqual([]);
    await sidecar.close();
  });

  it('fails cleanly, keeping the old cursor, when Gmail or Google refuses', async () => {
    gmail.add(vercelNov);
    const clock = new ManualClock('2026-11-20T06:00:00Z');
    const token = fakeToken();
    token.fail = { status: 400, body: { error: 'invalid_grant', error_description: 'Bad Request' } };
    const up = upstreamFetch({ token, gmail });
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { gmail: {} }, egressFetch: up.fetch });
    const r = await sidecar.runStream('gmail', 'receipts');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('"Testing" mode');
    expect(sidecar.state.getCursor('gmail', 'receipts', 'default')).toBeUndefined();

    token.fail = undefined;
    gmail.handle = () => new Response('{"error": "boom 1//gmail-refresh-token-0001"}', { status: 403 });
    const r2 = await sidecar.runStream('gmail', 'receipts');
    expect(r2.error).toContain('Gmail profile answered 403 (check that the Gmail API is enabled');
    expect(r2.error).not.toContain('refresh-token');
    expect(krnl.rows('expenses')).toHaveLength(0);
    await sidecar.close();
  });
});

describe('gmail pieces', () => {
  const receipt = (over: Partial<ParsedReceipt> = {}): ParsedReceipt => ({
    tier: 'A',
    vendor: 'Vercel',
    vendorSlug: 'vercel',
    senderDomain: 'vercel.com',
    kind: 'charge',
    amount: 20,
    currency: 'USD',
    date: '2026-11-03',
    confidence: 1,
    verifiedVendor: true,
    ...over,
  });

  it('matches subscriptions by key, whole name, alias or first word, refusing ambiguity', () => {
    const rows = [
      { id: 'r1', Name: 'Vercel Pro' },
      { id: 'r2', Name: 'GitHub Team' },
      { id: 'r3', Name: 'GitHub Copilot' },
      { id: 'r4', Name: 'Amazon Web Services' },
      { id: 'r5', Name: 'Something', 'Sync key': 'sub:openai' },
    ];
    expect(matchSubscription(rows, receipt(), {})).toMatchObject({ row: { id: 'r1' }, how: 'name' });
    expect(matchSubscription(rows, receipt({ vendor: 'GitHub', vendorSlug: 'github' }), {})).toMatchObject({ ambiguous: [{ id: 'r2' }, { id: 'r3' }] });
    expect(matchSubscription(rows, receipt({ vendor: 'AWS', vendorSlug: 'aws' }), {})).toBeNull();
    expect(matchSubscription(rows, receipt({ vendor: 'AWS', vendorSlug: 'aws' }), { aws: ['Amazon Web Services'] })).toMatchObject({ row: { id: 'r4' } });
    expect(matchSubscription(rows, receipt({ vendor: 'OpenAI', vendorSlug: 'openai' }), {})).toMatchObject({ row: { id: 'r5' }, how: 'key' });
  });

  it('plans writes: threshold, refunds, cancelled rows, exclusions and monotonic updates', () => {
    const cfg = parseGmailConfig({ exclude: ['GitHub'] });
    const roster = [
      { id: 'r1', Name: 'Vercel', 'Sync key': 'sub:vercel', 'Last charged': '2026-11-01' },
      { id: 'r2', Name: 'Supabase', 'Sync key': 'sub:supabase', Status: 'Cancelled' },
    ];
    const plan = planWrites(
      [
        { msgId: 'a', receipt: receipt({ date: '2026-10-30' }), authVerified: true },
        { msgId: 'b', receipt: receipt({ date: '2026-11-03', billingCycle: 'yearly' }), authVerified: true },
        { msgId: 'c', receipt: receipt({ date: '2026-11-05', kind: 'refund', amount: 5 }), authVerified: true },
        { msgId: 'd', receipt: receipt({ vendor: 'Supabase', vendorSlug: 'supabase' }), authVerified: true },
        { msgId: 'e', receipt: receipt({ vendor: 'GitHub', vendorSlug: 'github' }), authVerified: true },
        { msgId: 'f', receipt: receipt({ tier: 'B', confidence: 0.3 }), authVerified: true },
        { msgId: 'g', receipt: receipt({ tier: 'B', confidence: 0.5, amount: null, currency: null }), authVerified: true },
      ],
      roster,
      cfg,
    );
    expect(plan.ledger.map((l) => [l.key, l.Amount])).toEqual([
      [`led:gmail:vercel:2026-10-30:${hashId('a', 12)}`, 20],
      [`led:gmail:vercel:2026-11-03:${hashId('b', 12)}`, 20],
      [`led:gmail:supabase:2026-11-03:${hashId('d', 12)}`, 20],
      [`led:gmail:vercel:2026-11-05:${hashId('c', 12)}`, -5],
    ]);
    expect(plan.subscriptions).toEqual([
      { id: 'r1', values: { 'Last charged': '2026-11-03', Amount: 20, Currency: 'USD', 'Renews on': '2027-11-03', Billing: 'Yearly' }, day: '2026-11-03', vendor: 'Vercel', vendorSlug: 'vercel' },
    ]);
    expect(plan.alerts.map((a) => a.key)).toEqual([`charged-after-cancel:${hashId('d', 16)}`, `untracked:${hashId('g', 16)}`]);
  });

  it('computes renewals, checks authentication and validates its config', () => {
    expect(nextRenewal('2026-01-31', 'monthly')).toBe('2026-02-28');
    expect(nextRenewal('2026-12-15', 'monthly')).toBe('2027-01-15');
    expect(nextRenewal('2024-02-29', 'yearly')).toBe('2025-02-28');
    expect(nextRenewal('2026-11-30', 'quarterly')).toBe('2027-02-28');
    expect(nextRenewal('2026-11-30', 'weekly')).toBe('2026-12-07');

    expect(authenticated(['mx.google.com; dkim=pass header.i=@mail.vercel.com header.s=x; dmarc=fail'], 'vercel.com')).toBe(true);
    expect(authenticated(['mx.google.com; dkim=pass header.d=evil.com; dmarc=pass header.from=evil.com'], 'vercel.com')).toBe(false);
    expect(authenticated(['evil.example; dmarc=pass header.from=vercel.com'], 'vercel.com')).toBe(false);
    expect(authenticated([], 'vercel.com')).toBe(false);

    expect(() => parseGmailConfig({ senders: ['vercel.com) OR (anything'] })).toThrow('every sender');
    expect(() => parseGmailConfig({ threshold: 2 })).toThrow('threshold');
    expect(() => parseGmailConfig({ threshold: 0.5, alertFloor: 0.6 })).toThrow('alertFloor');
    expect(parseGmailConfig({ senders: ['Billing@Acme.com'], replaceSenders: true }).senders).toEqual(['billing@acme.com']);
  });
});
