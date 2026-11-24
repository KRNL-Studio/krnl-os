// Receipt and invoice parsing for the gmail connector: deterministic, no model, no network.
//
// Tier A: a parser per vendor whose billing mail we know (Vercel, GitHub, Stripe-hosted receipts,
//         Anthropic, OpenAI, Supabase, Cloudflare, AWS). It needs the sender's domain and a labelled
//         total ("Amount paid", "Total", ...) and then answers with confidence 1.
// Tier B: anything else from an allowed sender. It reads the sender, a currency and amount, the
//         date and a billing-cycle hint, and scores what it found from 0 to 1.
//
// A message counts only with positive evidence that money moved: a completed payment ("amount
// paid", "payment received", "thank you for your payment", "receipt", "charged", "invoice paid") or
// an issued refund or credit ("refund issued", "amount refunded", "credit memo"). An invoice that
// only says "Amount due" is not a charge; boilerplate such as "refund policy" or "non-refundable"
// is not a refund.
//
// Every scan here is bounded: HTML is stripped by a single forward pass (no regex over markup),
// input is capped before it is read, and every regex has bounded repetition with no nesting that
// could backtrack — a bounded scan per message, not a promise of strictly linear time.
//
// Nothing parsed here is written anywhere verbatim except the vendor name (sanitized), the amount,
// the currency, the date, the cycle and a sanitized invoice number.

import { slug } from './util.js';

/** HTML past this many characters is ignored. */
export const MAX_HTML_CHARS = 512 * 1024;
/** Text past this many characters is ignored, after stripping. */
export const MAX_TEXT_CHARS = 64 * 1024;

export type BillingCycle = 'monthly' | 'yearly' | 'quarterly' | 'weekly';

export interface EmailInput {
  /** The From header, e.g. `Vercel <invoice@vercel.com>`. */
  from: string;
  subject: string;
  /** The day the message was received, `YYYY-MM-DD` (UTC). */
  date: string;
  /** The body as plain text (see `bodyText`). */
  text: string;
}

export interface ParsedReceipt {
  tier: 'A' | 'B';
  vendor: string;
  vendorSlug: string;
  senderDomain: string;
  kind: 'charge' | 'refund';
  amount: number | null;
  currency: string | null;
  date: string;
  billingCycle?: BillingCycle;
  invoiceId?: string;
  /** 1 for a Tier A match; a deterministic score in [0, 1] otherwise. */
  confidence: number;
  /**
   * True only when the vendor is the sender's own verified domain (a Tier A vendor mailing from its
   * domain). A display name, a merchant named by a shared billing host (Stripe) or a Tier B guess
   * is never verified: writing those needs an explicit vendor binding in the gmail config.
   */
  verifiedVendor: boolean;
}

// ---- text ----

const BLOCK_TAGS = new Set(['br', 'p', 'div', 'tr', 'li', 'ul', 'ol', 'table', 'tbody', 'thead', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article', 'header', 'footer', 'hr']);
const CELL_TAGS = new Set(['td', 'th']);
const SKIP_TAGS = new Set(['script', 'style', 'title', 'noscript', 'template']);
const isNameChar = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  copy: '©',
  reg: '®',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  middot: '·',
  bull: '•',
  zwnj: '',
  zwj: '',
};

/** Decodes the HTML entities a receipt uses: named ones from a small table, and numeric ones. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,8});/g, (m, body: string) => {
    if (body[0] === '#') {
      const cp = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '';
    }
    return NAMED[body.toLowerCase()] ?? m;
  });
}

/**
 * HTML to text in one forward pass: tags dropped (block tags become line breaks, cells spaces),
 * comments and script/style/title contents skipped, entities decoded. Every index only moves
 * forward, so the cost is linear in the (capped) input whatever the markup looks like.
 */
export function stripHtml(html: string): string {
  const src = html.length > MAX_HTML_CHARS ? html.slice(0, MAX_HTML_CHARS) : html;
  const lower = src.toLowerCase();
  const out: string[] = [];
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      out.push(src.slice(i));
      break;
    }
    out.push(src.slice(i, lt));
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4);
      i = end === -1 ? src.length : end + 3;
      continue;
    }
    const gt = src.indexOf('>', lt + 1);
    if (gt === -1) break; // an unterminated tag: the rest is markup, not text
    let j = lt + 1;
    const closing = src.charCodeAt(j) === 47; // '/'
    if (closing) j++;
    let k = j;
    while (k < gt && isNameChar(src.charCodeAt(k))) k++;
    const name = lower.slice(j, k);
    if (!closing && SKIP_TAGS.has(name)) {
      const close = lower.indexOf(`</${name}`, gt + 1);
      if (close === -1) break;
      const end = src.indexOf('>', close);
      i = end === -1 ? src.length : end + 1;
      continue;
    }
    if (BLOCK_TAGS.has(name)) out.push('\n');
    else if (CELL_TAGS.has(name)) out.push(' ');
    i = gt + 1;
  }
  return normalizeText(decodeEntities(out.join('')));
}

/** Collapses runs of spaces, trims lines, drops empty runs of lines, and caps the length. */
export function normalizeText(s: string): string {
  const text = s
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t  -​  　]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter((l, idx, all) => l !== '' || (idx > 0 && all[idx - 1] !== ''))
    .join('\n')
    .trim();
  return text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text;
}

/** The best text of a message: its plain part if it has a useful one, else its HTML stripped. */
export function bodyText(parts: { plain?: string; html?: string }): string {
  const plain = parts.plain ? normalizeText(parts.plain.length > MAX_HTML_CHARS ? parts.plain.slice(0, MAX_HTML_CHARS) : parts.plain) : '';
  if (plain.length >= 20 || !parts.html) return plain;
  return stripHtml(parts.html);
}

// ---- senders ----

export interface Sender {
  name: string;
  address: string;
  domain: string;
}

const DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,62}\.){1,8}[a-z]{2,24}$/;

const LOCAL_PART = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}$/;

/**
 * The display name, address and domain of a From header, parsed as RFC 5322 does, or null. Quoted
 * strings (with `\"` escapes) and comments (nested, with escapes) are taken out first, so an
 * address written inside a quoted display name — `"Billing <billing@vercel.com>" <spoof@x.example>`
 * — is never the address. Exactly one mailbox is accepted: several (a comma outside quotes), a
 * group, more than one angle-addr, or an unclosed quote, comment or angle is refused.
 */
export function parseFrom(header: string): Sender | null {
  if (typeof header !== 'string' || header.length > 1000) return null;
  let outside = ''; // the header with quoted strings and comments removed
  let display = ''; // the display name: quoted text and plain text before the angle-addr
  let depth = 0;
  let quoted = false;
  let seenAngle = false;
  for (let i = 0; i < header.length; i++) {
    const c = header[i]!;
    if (quoted) {
      if (c === '\\') {
        if (i + 1 >= header.length) return null;
        display += header[++i];
      } else if (c === '"') {
        quoted = false;
        outside += ' ';
      } else display += c;
      continue;
    }
    if (depth > 0) {
      if (c === '\\') i++;
      else if (c === '(') depth++;
      else if (c === ')') depth--;
      if (depth === 0) outside += ' ';
      continue;
    }
    if (c === '"') {
      if (seenAngle) return null;
      quoted = true;
    } else if (c === '(') depth = 1;
    else if (c === ')') return null;
    else {
      if (c === '<') seenAngle = true;
      outside += c;
      if (!seenAngle) display += c;
    }
  }
  if (quoted || depth > 0) return null;
  // One mailbox only: no list, no group.
  if (/[,;:]/.test(outside)) return null;
  const opens = outside.split('<').length - 1;
  const closes = outside.split('>').length - 1;
  if (opens > 1 || opens !== closes) return null;
  let address: string;
  if (opens === 1) {
    const m = /^[^<>]*<\s*([^<>\s]{3,254})\s*>\s*$/.exec(outside);
    if (!m) return null;
    address = m[1]!.toLowerCase();
  } else {
    address = outside.trim().toLowerCase();
    display = '';
    if (/\s/.test(address)) return null;
  }
  const at = address.indexOf('@');
  if (at < 1 || at !== address.lastIndexOf('@')) return null;
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  if (!LOCAL_PART.test(local) || local.startsWith('.') || local.endsWith('.') || local.includes('..') || !DOMAIN.test(domain)) return null;
  const name = display.replace(/\s+/g, ' ').trim();
  return { name, address, domain };
}

/** True when `domain` is `allowed` or one of its subdomains. */
export const domainMatches = (domain: string, allowed: string): boolean => domain === allowed || domain.endsWith(`.${allowed}`);

const TWO_PART_TLDS = new Set(['co.uk', 'co.in', 'com.au', 'co.jp', 'com.br', 'co.nz', 'com.sg', 'co.za', 'com.mx', 'org.uk', 'net.in']);

/** The organisation label of a domain: `acme` for `billing.mail.acme.co.uk`. */
export function orgLabel(domain: string): string {
  const parts = domain.split('.');
  const tail = parts.slice(-2).join('.');
  const idx = TWO_PART_TLDS.has(tail) ? parts.length - 3 : parts.length - 2;
  return parts[Math.max(0, idx)] ?? domain;
}

/** A vendor name safe to show and write: letters, digits and a little punctuation, at most 60 characters. */
export function cleanVendor(name: string): string {
  return name
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N} .&'+-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim();
}

const SENDER_NOISE = /\b(billing|team|payments?|receipts?|invoices?|no-?reply|notifications?|support|accounts?|hq|inc|llc|ltd|pbc)\b\.?/gi;

/** A vendor name from the sender: the display name without "Billing", "Team" and the like, else the domain. */
export function vendorFromSender(s: Sender): string {
  const display = cleanVendor(s.name.replace(/\s+via\s+.*$/i, '').replace(SENDER_NOISE, ' ').replace(/[,]/g, ' '));
  if (display && !/@/.test(s.name) && display.length >= 2) return display;
  const label = orgLabel(s.domain);
  return cleanVendor(label.charAt(0).toUpperCase() + label.slice(1)) || s.domain;
}

// ---- amounts ----

export interface FoundAmount {
  amount: number;
  currency: string;
  index: number;
  negative: boolean;
}

const CURRENCY_OF: Record<string, string> = {
  $: 'USD',
  'us$': 'USD',
  usd: 'USD',
  '₹': 'INR',
  rs: 'INR',
  'rs.': 'INR',
  inr: 'INR',
  '€': 'EUR',
  eur: 'EUR',
  '£': 'GBP',
  gbp: 'GBP',
};

// Bounded, unnested repetition only: these cannot backtrack badly on any input.
const PREFIXED = /(-|−|\()?\s?(US\$|USD|INR|EUR|GBP|Rs\.?|₹|\$|€|£)\s{0,2}(-|−)?(\d[\d.,]{0,15})/gi;
// An optional lakh/crore unit may sit between the number and the currency: `1.5 lakh INR`.
const SUFFIXED = /(-|−)?(\d[\d.,]{0,15})\s{0,2}(?:(lakhs?|lacs?|crores?)\s{0,2})?(USD|INR|EUR|GBP|€|£|₹)(?![A-Za-z])/gi;

/** A number as receipts write it: `1,234.56`, `1,23,456.00` (Indian), `12,50` and `1.234,56` (European). */
export function parseNumber(raw: string): number | null {
  const s = raw.replace(/[.,]+$/, '');
  let n: number;
  if (/^\d{1,9}(\.\d{1,3})?$/.test(s)) n = Number(s);
  else if (/^\d{1,3}(,\d{3}){1,4}(\.\d{1,3})?$/.test(s)) n = Number(s.replace(/,/g, ''));
  else if (/^\d{1,2}(,\d{2}){1,4},\d{3}(\.\d{1,3})?$/.test(s)) n = Number(s.replace(/,/g, ''));
  else if (/^\d{1,9},\d{1,2}$/.test(s)) n = Number(s.replace(',', '.'));
  else if (/^\d{1,3}(\.\d{3}){1,4},\d{1,2}$/.test(s)) n = Number(s.replace(/\./g, '').replace(',', '.'));
  else return null;
  return Number.isFinite(n) && n >= 0 && n < 1e9 ? n : null;
}

/** Indian receipts write large amounts in lakh (100,000) and crore (10,000,000). */
const INDIAN_UNIT = /^\s{0,2}(lakhs?|lacs?|crores?|cr\.?)(?![A-Za-z])/i;

function indianScale(text: string, end: number): { factor: number; length: number } {
  const m = INDIAN_UNIT.exec(text.slice(end, end + 12));
  if (!m) return { factor: 1, length: 0 };
  return { factor: /^l/i.test(m[1]!) ? 100_000 : 10_000_000, length: m[0].length };
}

/** Every currency amount in `text`, in order. A prefixed and a suffixed reading of one amount count once. */
export function findAmounts(text: string): FoundAmount[] {
  const found: Array<FoundAmount & { end: number }> = [];
  for (const m of text.matchAll(PREFIXED)) {
    const n = parseNumber(m[4]!);
    const currency = CURRENCY_OF[m[2]!.toLowerCase()];
    if (n === null || !currency) continue;
    const lead = m[0].length - m[0].trimStart().length;
    const scale = indianScale(text, m.index! + m[0].length);
    const amount = Math.round(n * scale.factor * 100) / 100;
    if (!(amount < 1e12)) continue;
    found.push({ amount, currency, index: m.index! + lead, end: m.index! + m[0].length + scale.length, negative: !!(m[1] || m[3]) });
  }
  for (const m of text.matchAll(SUFFIXED)) {
    const n = parseNumber(m[2]!);
    const currency = CURRENCY_OF[m[4]!.toLowerCase()];
    if (n === null || !currency) continue;
    const factor = !m[3] ? 1 : /^l/i.test(m[3]) ? 100_000 : 10_000_000;
    const amount = Math.round(n * factor * 100) / 100;
    if (!(amount < 1e12)) continue;
    const start = m.index!;
    if (found.some((f) => start < f.end + 2 && start + m[0].length > f.index)) continue;
    found.push({ amount, currency, index: start, end: start + m[0].length, negative: !!m[1] });
  }
  return found.sort((a, b) => a.index - b.index).map(({ end: _end, ...f }) => f);
}

export const TOTAL_LABELS = Object.freeze([
  'amount paid',
  'total paid',
  'amount charged',
  'total charged',
  'payment amount',
  'grand total',
  'invoice total',
  'total amount',
  'total',
  'refund amount',
  'refunded',
  'refund of',
  'credit of',
]);

/** The first amount within 80 characters after one of `labels` (tried in order), or null. */
export function labeledAmount(text: string, labels: readonly string[] = TOTAL_LABELS): FoundAmount | null {
  const lower = text.toLowerCase();
  for (const label of labels) {
    let idx = lower.indexOf(label);
    for (let tries = 0; idx !== -1 && tries < 25; tries++) {
      const before = idx > 0 ? lower.charCodeAt(idx - 1) : 32;
      // `total` must not be the tail of `subtotal`.
      if (!(before >= 97 && before <= 122)) {
        const from = idx + label.length;
        const hit = findAmounts(text.slice(from, from + 80))[0];
        if (hit) return { ...hit, index: from + hit.index };
      }
      idx = lower.indexOf(label, idx + label.length);
    }
  }
  return null;
}

// ---- hints ----

/** The billing cycle a receipt mentions, if it mentions exactly one kind. */
export function cycleHint(text: string): BillingCycle | undefined {
  const t = text.length > 8000 ? text.slice(0, 8000) : text;
  const yearly = /\b(annual(ly)?|yearly|per year|a year|\/ ?(yr|year)|12 months)\b/i.test(t);
  const monthly = /\b(monthly|per month|a month|\/ ?(mo|month))\b/i.test(t);
  const quarterly = /\bquarterly\b/i.test(t);
  const weekly = /\bweekly\b/i.test(t);
  const hits = [yearly && 'yearly', monthly && 'monthly', quarterly && 'quarterly', weekly && 'weekly'].filter(Boolean) as BillingCycle[];
  return hits.length === 1 ? hits[0] : undefined;
}

const INVOICE_ID = /\b(?:invoice|receipt|order)\s{0,2}(?:number|no\.?|#|id)?\s{0,2}[:#]?\s{0,2}#?([A-Z0-9][A-Z0-9-]{3,39})\b/gi;

const HASH_ID = /(?:^|\s)#([A-Z0-9][A-Z0-9-]{3,39})\b/i;

/**
 * The first invoice or receipt number (one that contains a digit), upper-cased: after "invoice",
 * "receipt" or "order", else a `#1234-5678` reference. A capture without a digit is retried one
 * character on, so "Invoice\nInvoice INV-1" still finds INV-1.
 */
export function invoiceIdOf(text: string): string | undefined {
  const t = text.length > 8000 ? text.slice(0, 8000) : text;
  const re = new RegExp(INVOICE_ID.source, 'gi');
  for (let n = 0; n < 20; n++) {
    const m = re.exec(t);
    if (!m) break;
    if (/\d/.test(m[1]!)) return m[1]!.toUpperCase();
    re.lastIndex = m.index + 1;
  }
  const h = HASH_ID.exec(t);
  return h && /\d/.test(h[1]!) ? h[1]!.toUpperCase() : undefined;
}

/**
 * Affirmative, past-tense evidence of a completed payment. Not a bare "receipt" (a due invoice says
 * "you will receive a receipt"), and not "will be charged".
 */
export const PAID =
  /\b(amount paid|total paid|paid on|paid with|paid via|paid by|you paid|invoice paid|paid in full|status:?\s{0,3}paid|payment (received|successful|succeeded|complete|completed|confirmed|processed)|payment confirmation|successful payment|thanks? (you )?for your (payment|purchase|order)|receipt for your (payment|purchase|order)|payment receipt|your (\w{1,30} ){0,2}receipt|receipt (from|#|no\.?|number)|here('s| is) your receipt|amount charged|total charged|(has been|was|were|we('ve| have)?|successfully) charged|charged (to|on) your)\b/i;
/** Affirmative evidence of an issued refund or credit. */
export const ISSUED_CREDIT =
  /\b(refunds? (has been |have been |was |were )?(issued|processed|initiated|completed|sent)|we('ve| have)? (issued (a|your) refund|refunded)|amount refunded|total refunded|total refund|refunded (to|amount)|(has|have) been refunded|(was|were) refunded|refund of [^.\n]{0,60}(issued|processed|initiated|completed|on its way)|credit (memo|note)|credit issued|(has|have) been credited)\b/i;
/**
 * Clauses that never count as evidence: a payment yet to happen ("you will receive a receipt after
 * payment", "amount due", "pay now") or policy boilerplate ("refund policy", "non-refundable",
 * "if you request a refund"). They are dropped before a message is classified.
 */
const CONDITIONAL =
  /\b(will (receive|get|be (sent|emailed|charged|billed|refunded|credited))|(upon|after|following|on receipt of) payment|once (paid|payment|you pay)|when (paid|you pay|payment is)|amount due|invoice due|balance due|total due|due (date|on|by)|is due|pay now|please pay|pay (this|your|the) invoice|if you|to avoid)\b/i;
const POLICY =
  /\b(refund policy|cancellation policy|non-?refundable|eligible for (a )?refunds?|request a refund|refunds are (processed|issued|available)|refunds? (is |are )?available|may be refunded|terms (of service|and conditions))\b/i;

/** The text in clauses (lines and sentences), at most `max` of them. */
export function clausesOf(text: string, max = 400): string[] {
  return text
    .split(/\n+|(?<=[.!?])\s+(?=[A-Z(])/)
    .slice(0, max)
    .map((c) => c.trim())
    .filter(Boolean);
}

/** The message without the clauses that never count as payment or refund evidence. */
export function evidenceText(subject: string, text: string): string {
  return [subject, ...clausesOf(text)].filter((c) => !CONDITIONAL.test(c) && !POLICY.test(c)).join('\n');
}

/**
 * The amount a refund is for: the one nearest the affirmative refund phrase, in its own clause —
 * first an amount after the phrase, else the last one before it. "Original payment: $100.00.
 * Refund issued: $10.00" is a $10.00 refund.
 */
export function refundAmount(evidence: string): FoundAmount | null {
  for (const clause of evidence.split('\n')) {
    const m = ISSUED_CREDIT.exec(clause) ?? /\b(refund(ed)?|credit(ed)?)\b/i.exec(clause);
    if (!m || !ISSUED_CREDIT.test(evidence)) continue;
    const amounts = findAmounts(clause);
    const after = amounts.find((a) => a.index >= m.index);
    const before = amounts.filter((a) => a.index < m.index).at(-1);
    const hit = after ?? before;
    if (hit) return hit;
  }
  return null;
}

const FAILED = /\b(payment (failed|declined|unsuccessful)|failed payment|card (was )?declined|could ?n[o']t (be )?(charge|process)|unable to (charge|process)|past due|overdue)\b/i;
const RECEIPT_WORDS = /\b(receipts?|invoices?|payment|paid|charged?|billing|statement|renew(al|ed|s)?|subscription|order|refund(ed)?)\b/i;
const MARKETING = /\b(\d{1,2}% off|webinar|newsletter|sale ends|limited time|register now|join us|save \d|promo code)\b/i;

// ---- Tier A ----

export interface VendorParser {
  slug: string;
  name: string;
  /** Other names the vendor goes by. */
  aka?: readonly string[];
  domains: readonly string[];
  /** Words that must appear (subject or body) for a sender domain shared with other mail. */
  requires?: RegExp;
  labels?: readonly string[];
  cycle?: BillingCycle;
  /** A vendor named in the receipt itself (Stripe-hosted receipts name the merchant). */
  vendorOf?(e: EmailInput): string | null;
}

const STRIPE_MERCHANT = /\b(?:receipt|invoice)\s+from\s+([^#[\]\n]{2,60}?)(?:\s+#|\s+\[|\s+-\s|\s*$)/i;

export const VENDOR_PARSERS: readonly VendorParser[] = Object.freeze([
  { slug: 'vercel', name: 'Vercel', domains: ['vercel.com'], labels: ['amount paid', 'total'] },
  { slug: 'github', name: 'GitHub', domains: ['github.com'], labels: ['total', 'amount'] },
  { slug: 'anthropic', name: 'Anthropic', domains: ['anthropic.com'], labels: ['amount paid', 'total'] },
  { slug: 'openai', name: 'OpenAI', domains: ['openai.com'], labels: ['amount paid', 'total'] },
  { slug: 'supabase', name: 'Supabase', domains: ['supabase.com', 'supabase.io'], labels: ['amount paid', 'total'] },
  { slug: 'cloudflare', name: 'Cloudflare', domains: ['cloudflare.com'], labels: ['amount paid', 'total'] },
  {
    slug: 'aws',
    name: 'AWS',
    aka: ['Amazon Web Services'],
    domains: ['amazonaws.com', 'aws.amazon.com', 'amazon.com'],
    requires: /\b(amazon web services|aws)\b/i,
    labels: ['amount paid', 'total amount', 'total'],
    cycle: 'monthly',
  },
  {
    // Stripe sends receipts on behalf of many merchants: the vendor is the merchant it names.
    slug: 'stripe',
    name: 'Stripe',
    domains: ['stripe.com'],
    labels: ['amount paid', 'total'],
    vendorOf: (e) => {
      const m = STRIPE_MERCHANT.exec(e.subject.slice(0, 300));
      return m ? cleanVendor(m[1]!.replace(/,?\s+(inc|llc|ltd|pbc)\.?$/i, '')) || null : null;
    },
  },
]);

/** The confidence of a stripe.com receipt whose merchant claims to be a vendor with its own sending domain. */
export const IMPERSONATION_CONFIDENCE = 0.5;

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** True when `merchant` is (or its first word is) the name of a vendor other than `via` that sends its own receipts. */
function impersonates(merchant: string, via: VendorParser): boolean {
  const whole = squash(merchant);
  const first = merchant.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)[0] ?? '';
  return VENDOR_PARSERS.some((o) => o !== via && !o.vendorOf && [o.slug, o.name, ...(o.aka ?? [])].map(squash).some((n) => n === whole || n === first));
}

/** A Tier A receipt; null when a known vendor's mail is plainly not billing; undefined to fall through to Tier B. */
function tierA(e: EmailInput, sender: Sender, kind: 'charge' | 'refund'): ParsedReceipt | null | undefined {
  const head = `${e.subject}\n${e.text.slice(0, 4000)}`;
  for (const v of VENDOR_PARSERS) {
    if (!v.domains.some((d) => domainMatches(sender.domain, d))) continue;
    if (v.requires && !v.requires.test(head)) continue;
    if (!RECEIPT_WORDS.test(e.subject) && !RECEIPT_WORDS.test(e.text.slice(0, 600))) return null;
    const hit = labeledAmount(e.text, v.labels ?? TOTAL_LABELS) ?? labeledAmount(e.text);
    if (!hit) return undefined; // no labelled total: not a format we know, so Tier B scores it
    let vendor = v.name;
    let vendorSlug = v.slug;
    let confidence = 1;
    if (v.vendorOf) {
      const named = v.vendorOf(e);
      if (!named) return undefined;
      vendor = named;
      vendorSlug = slug(named);
      // Any Stripe account can name itself anything. A vendor that mails its receipts from its own
      // domain is never believed when the receipt comes through stripe.com instead: an alert at most.
      if (impersonates(named, v)) confidence = IMPERSONATION_CONFIDENCE;
    }
    const out: ParsedReceipt = {
      tier: 'A',
      vendor,
      vendorSlug,
      senderDomain: sender.domain,
      kind,
      amount: hit.amount,
      currency: hit.currency,
      date: e.date,
      confidence,
      // Only the sender's own (DKIM/DMARC-checked) domain names a vendor; a merchant a shared host names does not.
      verifiedVendor: !v.vendorOf,
    };
    if (confidence < 1) out.tier = 'B';
    const cycle = cycleHint(e.text) ?? v.cycle;
    if (cycle) out.billingCycle = cycle;
    const id = invoiceIdOf(`${e.subject}\n${e.text}`);
    if (id) out.invoiceId = id;
    return out;
  }
  return undefined;
}

// ---- Tier B ----

const round2 = (n: number) => Math.round(n * 100) / 100;

/** A deterministic score for what a generic receipt shows, in [0, 1]. */
export function tierBScore(f: { amount: boolean; labelled: boolean; subjectWords: boolean; invoiceId: boolean; cycle: boolean; billingSender: boolean; marketing: boolean; manyAmounts: boolean }): number {
  let s = 0;
  if (f.amount) s += 0.35;
  if (f.labelled) s += 0.2;
  if (f.subjectWords) s += 0.2;
  if (f.invoiceId) s += 0.1;
  if (f.cycle) s += 0.05;
  if (f.billingSender) s += 0.1;
  if (f.marketing) s -= 0.3;
  if (f.manyAmounts && !f.labelled) s -= 0.1;
  return round2(Math.min(1, Math.max(0, s)));
}

function tierB(e: EmailInput, sender: Sender, kind: 'charge' | 'refund'): ParsedReceipt | null {
  const labelled = labeledAmount(e.text);
  const all = findAmounts(e.text.length > 16_000 ? e.text.slice(0, 16_000) : e.text);
  const hit = labelled ?? all[0] ?? null;
  const distinct = new Set(all.map((a) => `${a.currency}:${a.amount}`));
  const local = sender.address.slice(0, sender.address.indexOf('@'));
  const cycle = cycleHint(e.text);
  const invoiceId = invoiceIdOf(`${e.subject}\n${e.text}`);
  const confidence = tierBScore({
    amount: !!hit,
    labelled: !!labelled,
    subjectWords: RECEIPT_WORDS.test(e.subject),
    invoiceId: !!invoiceId,
    cycle: !!cycle,
    billingSender: /^(billing|invoices?|receipts?|payments?|accounts?|finance|noreply|no-reply)\b/.test(local),
    marketing: MARKETING.test(`${e.subject}\n${e.text.slice(0, 4000)}`),
    manyAmounts: distinct.size > 3,
  });
  if (!hit && confidence < 0.3) return null;
  const vendor = vendorFromSender(sender);
  const out: ParsedReceipt = {
    tier: 'B',
    vendor,
    vendorSlug: slug(vendor),
    senderDomain: sender.domain,
    kind,
    amount: hit ? hit.amount : null,
    currency: hit ? hit.currency : null,
    date: e.date,
    confidence,
    verifiedVendor: false,
  };
  if (cycle) out.billingCycle = cycle;
  if (invoiceId) out.invoiceId = invoiceId;
  return out;
}

/**
 * A receipt, a refund, or null (a failed payment, an invoice that is only due, or anything that is
 * not billing). Tier A answers first; Tier B covers whatever Tier A does not recognise.
 */
export function parseReceipt(e: EmailInput): ParsedReceipt | null {
  const sender = parseFrom(e.from);
  if (!sender || !/^\d{4}-\d{2}-\d{2}$/.test(e.date)) return null;
  const subject = e.subject.slice(0, 500);
  const email = { ...e, subject, text: e.text.length > MAX_TEXT_CHARS ? e.text.slice(0, MAX_TEXT_CHARS) : e.text };
  const head = `${subject}\n${email.text.slice(0, 2000)}`;
  if (FAILED.test(head)) return null;
  // Money moved, or it did not count: conditional and policy clauses are dropped first, then
  // affirmative evidence is required. "Amount due" alone is a bill, not a charge.
  const evidence = evidenceText(subject, email.text.slice(0, 16_000));
  const kind = ISSUED_CREDIT.test(evidence) ? 'refund' : PAID.test(evidence) ? 'charge' : null;
  if (!kind) return null;
  const a = tierA(email, sender, kind);
  const r = a === undefined ? tierB(email, sender, kind) : a;
  if (r && kind === 'refund') {
    // A refund is for the amount next to the refund phrase, never the first or largest one.
    const hit = refundAmount(evidence);
    if (hit) return { ...r, amount: hit.amount, currency: hit.currency };
  }
  return r;
}
