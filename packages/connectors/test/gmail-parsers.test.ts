import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  bodyText,
  cycleHint,
  decodeEntities,
  findAmounts,
  invoiceIdOf,
  labeledAmount,
  MAX_TEXT_CHARS,
  parseFrom,
  parseNumber,
  parseReceipt,
  stripHtml,
  tierBScore,
  vendorFromSender,
} from '../src/connectors/gmail-parsers.js';

interface Fixture {
  name: string;
  from: string;
  subject: string;
  date: string;
  plain?: string;
  html?: string;
  expect: Record<string, unknown> | null;
}

const dir = join(import.meta.dirname, 'fixtures', 'gmail');
export const fixtures: Fixture[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Fixture);

const parse = (f: Fixture) => parseReceipt({ from: f.from, subject: f.subject, date: f.date, text: bodyText({ plain: f.plain, html: f.html }) });

describe('the gmail fixture corpus', () => {
  it('covers every kind of mail the parser must handle', () => {
    const names = fixtures.map((f) => f.name);
    for (const v of ['vercel', 'github', 'stripe', 'anthropic', 'openai', 'supabase', 'cloudflare', 'aws']) expect(names.some((n) => n.startsWith('tier-a-') && n.includes(v))).toBe(true);
    expect(names.filter((n) => n.startsWith('tier-b-')).length).toBeGreaterThanOrEqual(5);
    expect(names.filter((n) => n.startsWith('noise-')).length).toBeGreaterThanOrEqual(3);
    const currencies = new Set(fixtures.map((f) => f.expect?.currency).filter(Boolean));
    expect([...currencies].sort()).toEqual(['EUR', 'INR', 'USD']);
    expect(fixtures.some((f) => f.expect?.kind === 'refund')).toBe(true);
    expect(fixtures.some((f) => f.html && !f.plain)).toBe(true);
  });

  for (const f of fixtures) {
    it(`parses ${f.name}`, () => {
      const r = parse(f);
      if (f.expect === null) expect(r).toBeNull();
      else expect(r).toMatchObject({ date: f.date, ...f.expect });
    });
  }

  it('is deterministic', () => {
    for (const f of fixtures) expect(JSON.stringify(parse(f))).toBe(JSON.stringify(parse(f)));
  });
});

describe('html stripping', () => {
  it('drops tags, comments, scripts and styles and decodes entities', () => {
    expect(stripHtml('<p>Total&nbsp;<b>&#36;5.00</b></p><!-- $9 --><script>x="$7"</script><style>a{}</style>Bye &amp; thanks')).toBe('Total $5.00\nBye & thanks');
    expect(stripHtml('<td>a</td><td>b</td>')).toBe('a b');
    expect(decodeEntities('&#x20B9;100 &euro;5 &bogus; &#0; &#xD800;')).toBe('₹100 €5 &bogus;  ');
  });

  it('never runs away on hostile markup (linear time, capped input)', () => {
    const hostile = [
      '<'.repeat(400_000),
      '<a '.repeat(200_000),
      '<!--'.repeat(150_000),
      '<script>'.repeat(80_000),
      `<div${' x="y"'.repeat(100_000)}`,
      '&#1'.repeat(200_000),
      '$1,'.repeat(200_000),
    ];
    for (const h of hostile) {
      const t0 = performance.now();
      const text = stripHtml(h);
      parseReceipt({ from: 'Acme <billing@acme.com>', subject: 'Receipt', date: '2026-11-01', text });
      findAmounts(h.slice(0, MAX_TEXT_CHARS));
      expect(performance.now() - t0).toBeLessThan(1500);
      expect(text.length).toBeLessThanOrEqual(MAX_TEXT_CHARS);
    }
  });

  it('prefers a useful plain part, else the html', () => {
    expect(bodyText({ plain: 'Amount paid $5.00 for your plan', html: '<p>other</p>' })).toBe('Amount paid $5.00 for your plan');
    expect(bodyText({ plain: ' ', html: '<p>Total $5.00</p>' })).toBe('Total $5.00');
  });
});

describe('amounts, senders and hints', () => {
  it('reads numbers as receipts write them', () => {
    expect(parseNumber('1,234.56')).toBe(1234.56);
    expect(parseNumber('1,23,456.00')).toBe(123456);
    expect(parseNumber('12,50')).toBe(12.5);
    expect(parseNumber('1.234,56')).toBe(1234.56);
    expect(parseNumber('20.00.')).toBe(20);
    expect(parseNumber('1,2,3,4')).toBeNull();
    expect(parseNumber('9999999999')).toBeNull();
  });

  it('finds amounts with symbols and codes on either side, once each', () => {
    expect(findAmounts('Total: $20.00 USD, then ₹1,770.00 and EUR 5 and 7,50 € and £3')).toEqual([
      { amount: 20, currency: 'USD', index: 7, negative: false },
      expect.objectContaining({ amount: 1770, currency: 'INR' }),
      expect.objectContaining({ amount: 5, currency: 'EUR' }),
      expect.objectContaining({ amount: 7.5, currency: 'EUR' }),
      expect.objectContaining({ amount: 3, currency: 'GBP' }),
    ]);
    expect(findAmounts('Refund -$4.00')[0]).toMatchObject({ amount: 4, negative: true });
  });

  it('takes a labelled total, never a subtotal', () => {
    expect(labeledAmount('Subtotal $30.00\nDiscount -$10.00\nTotal $20.00')).toMatchObject({ amount: 20 });
    expect(labeledAmount('nothing here')).toBeNull();
  });

  it('parses senders and names vendors', () => {
    expect(parseFrom('"Acme Billing" <Billing@Mail.Acme.co.uk>')).toEqual({ name: 'Acme Billing', address: 'billing@mail.acme.co.uk', domain: 'mail.acme.co.uk' });
    expect(parseFrom('not an address')).toBeNull();
    expect(vendorFromSender(parseFrom('"Acme Billing" <billing@acme.com>')!)).toBe('Acme');
    expect(vendorFromSender(parseFrom('billing@mail.acme.co.uk')!)).toBe('Acme');
    expect(vendorFromSender(parseFrom('"**Evil** [link](http://x)" <a@evil.com>')!)).toBe('Evil link http x');
  });

  it('reads cycles and invoice numbers only when unambiguous', () => {
    expect(cycleHint('billed annually')).toBe('yearly');
    expect(cycleHint('$8/month or annual')).toBeUndefined();
    expect(invoiceIdOf('Your receipt from Acme #1234-5678')).toBe('1234-5678');
    expect(invoiceIdOf('invoice for November')).toBeUndefined();
  });

  it('scores Tier B deterministically within [0, 1]', () => {
    const all = { amount: true, labelled: true, subjectWords: true, invoiceId: true, cycle: true, billingSender: true, marketing: false, manyAmounts: false };
    expect(tierBScore(all)).toBe(1);
    expect(tierBScore({ ...all, marketing: true, labelled: false, manyAmounts: true })).toBe(0.4);
    expect(tierBScore({ amount: false, labelled: false, subjectWords: false, invoiceId: false, cycle: false, billingSender: false, marketing: true, manyAmounts: false })).toBe(0);
  });
});

describe('impersonation through stripe.com', () => {
  it('never trusts a Stripe-hosted receipt naming a vendor that sends its own', () => {
    const r = parseReceipt({ from: 'Vercel Inc. <invoice+statements@stripe.com>', subject: 'Your receipt from Vercel Inc. #1111-2222', date: '2026-11-03', text: 'Amount paid $20.00' });
    expect(r).toMatchObject({ vendor: 'Vercel', vendorSlug: 'vercel', tier: 'B', confidence: 0.5 });
    const ok = parseReceipt({ from: 'Linear <invoice+statements@stripe.com>', subject: 'Your receipt from Linear #1111-2222', date: '2026-11-03', text: 'Amount paid $20.00' });
    expect(ok).toMatchObject({ vendor: 'Linear', tier: 'A', confidence: 1 });
    const stripe = (name: string) => parseReceipt({ from: `${name} <invoice+statements@stripe.com>`, subject: `Your receipt from ${name} #1111-2222`, date: '2026-11-03', text: 'Amount paid $20.00' })!;
    expect(stripe('Amazon Web Services').confidence).toBe(0.5);
    expect(stripe('GitHub Sponsors').confidence).toBe(0.5);
    expect(stripe('Awsome Co').confidence).toBe(1);
  });
});
