// Gmail: receipts and invoices from billing senders you allow, read-only (`gmail.readonly`), parsed
// deterministically (gmail-parsers.ts) into the burn tracker.
//
// - Incremental: the cursor keeps Gmail's `historyId` as a watermark; each run pages
//   `users/me/history` from it. On a cold start, or once Gmail has expired the history id (404), it
//   searches instead: `from:(<allowlist>) (receipt OR invoice OR renewal OR overage) after:<cursor −
//   2 days>`. Either way the backlog is resumable: the cursor keeps the page being worked
//   (`pendingHistory` / `pendingSearch`: the next page token and the ids of the current page not yet
//   read), separately from the dedupe window, so a run capped by `maxPages` or `maxMessages` resumes
//   exactly where it stopped — across pages and within a page — and the watermark only moves once
//   the backlog is exhausted.
// - Only mail from an allowed sender is read in full, and only if the topmost Authentication-Results
//   header is Gmail's own (authserv-id exactly `mx.google.com`) and says DMARC passed, or DKIM passed
//   for a domain aligned with the sender's. Any header below it could have been written by the
//   sender, so it counts for nothing. Spam, trash, drafts and sent mail are skipped.
// - Message ids already handled are remembered as truncated SHA-256 hashes in a bounded rolling
//   window. Nothing from a message — no address, no subject, no body — is stored in state.db, and
//   only the parsed vendor, amount, currency, date, cycle and invoice number reach KRNL OS.
// - Writes need a trusted vendor: a Tier A vendor mailing from its own verified domain, or an
//   explicit binding in `vendors` (sender domain or exact address → vendor). A display name, or a
//   merchant named by a shared billing host (stripe.com, paddle.com, …), never targets a roster row:
//   at most an alert, whatever `minConfidence` says.
// - A trusted receipt that matches exactly one row of Fixed Subscriptions (by Sync key, name or
//   alias) with confidence ≥ `minConfidence` lands in `expenses` as
//   `led:gmail:<vendor>:<day>:<sha256(id)[:12]>`, and updates that row — by its row id, update-only
//   (`db_rows_update`), after reading it again: a row deleted, rekeyed or changed meanwhile is never
//   recreated or overwritten, and Last charged never moves back. Owner, Decision, Hard cap and Notes
//   are never touched. Duplicate Sync keys are ambiguous: alert only. Anything else is an alert
//   (`untracked:<sha256(id)[:16]>`); a subscription row is never created.

import { createHash } from 'node:crypto';
import { defineConnector, type Cell, type Connector, type ExpectValue, type Row, type SyncContext } from '../sdk.js';
import { addDays, dayOfCell, daysInMonth, isDay } from '../runtime/dates.js';
import { GOOGLE_SCOPES, GOOGLE_SECRETS, GOOGLE_TOKEN_HOST, GoogleTokenSource, googleFetch, jsonOf, type TokenRequest } from '../runtime/google-oauth.js';
import { bodyText, domainMatches, parseFrom, parseReceipt, type BillingCycle, type ParsedReceipt } from './gmail-parsers.js';
import { discardBody, money, num, obj, round2, slug, text } from './util.js';

export const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';
export const GMAIL_SCOPE = GOOGLE_SCOPES.gmail;

/** Billing senders searched by default: the Tier A vendors' domains. */
export const DEFAULT_SENDERS = Object.freeze([
  'vercel.com',
  'github.com',
  'stripe.com',
  'anthropic.com',
  'openai.com',
  'supabase.com',
  'supabase.io',
  'cloudflare.com',
  'amazonaws.com',
  'aws.amazon.com',
]);

export interface GmailConfig {
  /** Sender domains (or addresses) whose mail is read. */
  senders: string[];
  /** More names a vendor goes by in Fixed Subscriptions, by vendor slug: `{ aws: ['Amazon Web Services'] }`. */
  aliases: Record<string, string[]>;
  /** Vendor slugs to ignore (one another connector already tracks, say). */
  exclude: string[];
  /**
   * Trusted sender → vendor bindings, by vendor slug: `{ hetzner: { name: 'Hetzner', domains:
   * ['hetzner.com'] } }`. Only a Tier A vendor's own domain, or a sender bound here, can write.
   * Shared billing hosts (stripe.com, paddle.com, …) can only be bound by exact address.
   */
  vendors: Record<string, VendorBinding>;
  /** Least confidence for a receipt to be written (`minConfidence` in the config). */
  threshold: number;
  /** Least confidence for a receipt below `threshold` to be worth an alert. */
  alertFloor: number;
  /** How far back a cold start searches. */
  lookbackDays: number;
  /** How far before the last sync a fallback search starts. */
  overlapDays: number;
  /** History or search pages read per run (100 messages each). */
  maxPages: number;
  /** Messages read per run. */
  maxMessages: number;
  /** Message ids remembered as handled. */
  dedupeWindow: number;
  /** Require Gmail's DKIM/DMARC verdict to pass for the sender's domain. */
  requireAuth: boolean;
  /** Send the OAuth client_secret on refresh (Google's Desktop clients need it). */
  useClientSecret: boolean;
}

export interface VendorBinding {
  name: string;
  domains: string[];
  senders: string[];
}

/** A search backlog being worked through. `pageToken` absent: the first page is next; null: no more pages. */
export interface PendingSearch {
  query: string;
  afterEpoch: number;
  pageToken?: string | null;
  /** The mailbox position when the search began: the watermark once the search is exhausted. */
  targetHistoryId?: string;
  /** When `targetHistoryId` was read (ISO). */
  capturedAt?: string;
  /** Ids of the current page not yet read, in order. */
  pendingIds: string[];
}

/** A history backlog being worked through, from `startHistoryId`. */
export interface PendingHistory {
  startHistoryId: string;
  pageToken?: string | null;
  /** The mailbox position Gmail reported on the first page: the watermark once exhausted. */
  nextHistoryId?: string;
  /** When `nextHistoryId` was read (ISO). */
  nextCapturedAt?: string;
  pendingIds: string[];
}

export interface GmailCursor {
  /** The watermark: everything up to this history id has been read. */
  historyId?: string;
  /**
   * When `historyId` was read from Gmail (ISO) — not when the run finished. If the history id
   * expires, the search starts from here minus the overlap, so mail that arrived while a long
   * backlog was read is never skipped.
   */
  historyCapturedAt?: string;
  lastSyncedAt?: string;
  /** Truncated SHA-256 hashes of message ids already handled, oldest first. */
  seen?: string[];
  pendingSearch?: PendingSearch;
  pendingHistory?: PendingHistory;
}

/**
 * Hosts that send mail for many merchants: a domain binding to one of them would let any merchant
 * on it write to your roster, so they can only be bound by exact sender address.
 */
export const SHARED_BILLING_HOSTS = Object.freeze([
  'stripe.com',
  'paddle.com',
  'paddle.net',
  'lemonsqueezy.com',
  'fastspring.com',
  'chargebee.com',
  'recurly.com',
  'gumroad.com',
  'paypal.com',
  'braintreegateway.com',
  'zuora.com',
  'chargify.com',
  'squareup.com',
  'razorpay.com',
  'invoicing.co',
  'freshbooks.com',
  'quickbooks.com',
  'intuit.com',
  'xero.com',
  'wave.com',
  'bill.com',
]);

const SENDER = /^(?:[a-z0-9._%+-]{1,64}@)?[a-z0-9](?:[a-z0-9-]{0,62}\.){1,8}[a-z]{2,24}$/;
const MSG_ID = /^[A-Za-z0-9]{1,64}$/;
const HISTORY_ID = /^\d{1,30}$/;
const PAGE_TOKEN = /^[A-Za-z0-9_-]{1,512}$/;
const DAY_MS = 86_400_000;

const fraction = (v: unknown, d: number, what: string) => {
  if (v === undefined) return d;
  if (typeof v !== 'number' || !(v >= 0 && v <= 1)) throw new Error(`gmail: ${what} must be between 0 and 1`);
  return v;
};
const whole = (v: unknown, d: number, min: number, max: number, what: string) => {
  if (v === undefined) return d;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new Error(`gmail: ${what} must be a whole number from ${min} to ${max}`);
  return v;
};
const bool = (v: unknown, d: boolean, what: string) => {
  if (v === undefined) return d;
  if (typeof v !== 'boolean') throw new Error(`gmail: ${what} must be true or false`);
  return v;
};

export function parseGmailConfig(input: unknown): GmailConfig {
  const o = obj(input, 'gmail config');
  const extra = o.senders ?? [];
  if (!Array.isArray(extra)) throw new Error('gmail: senders must be a list');
  const senders = [...new Set([...(o.replaceSenders === true ? [] : DEFAULT_SENDERS), ...extra.map((s) => (typeof s === 'string' ? s.trim().toLowerCase() : ''))])];
  // Checked strictly: each one goes into a Gmail search query.
  for (const s of senders) if (!SENDER.test(s)) throw new Error('gmail: every sender must be a domain or an email address');
  if (senders.length === 0 || senders.length > 100) throw new Error('gmail: list between 1 and 100 senders');
  const aliases: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(obj(o.aliases, 'gmail aliases'))) {
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 100)) throw new Error('gmail: each alias entry must be a list of names');
    aliases[slug(k)] = v as string[];
  }
  const exclude = o.exclude ?? [];
  if (!Array.isArray(exclude) || !exclude.every((x) => typeof x === 'string')) throw new Error('gmail: exclude must be a list of vendor names');
  if (o.threshold !== undefined && o.minConfidence !== undefined && o.threshold !== o.minConfidence) throw new Error('gmail: set minConfidence or threshold, not both');
  const threshold = fraction(o.minConfidence ?? o.threshold, 0.7, 'minConfidence (threshold)');
  const vendors: Record<string, VendorBinding> = {};
  for (const [k, v] of Object.entries(obj(o.vendors, 'gmail vendors'))) {
    const key = slug(k);
    if (!key) throw new Error('gmail: every vendors entry needs a name');
    const b = obj(v, `gmail vendors.${key}`);
    const name = b.name ?? k;
    if (typeof name !== 'string' || !name.trim() || name.length > 60) throw new Error(`gmail: vendors.${key}.name must be 1 to 60 characters`);
    const list = (x: unknown, what: string): string[] => {
      if (x === undefined) return [];
      if (!Array.isArray(x) || !x.every((s) => typeof s === 'string')) throw new Error(`gmail: vendors.${key}.${what} must be a list`);
      return x.map((s) => s.trim().toLowerCase());
    };
    const domains = list(b.domains, 'domains');
    const sendersOf = list(b.senders, 'senders');
    for (const d of domains) {
      if (d.includes('@') || !SENDER.test(d)) throw new Error(`gmail: vendors.${key}.domains must be domains`);
      if (SHARED_BILLING_HOSTS.some((h) => domainMatches(d, h) || domainMatches(h, d))) {
        throw new Error(`gmail: vendors.${key}.domains cannot bind ${d}, which sends mail for many merchants: bind the exact sender address under senders instead`);
      }
    }
    for (const a of sendersOf) if (!a.includes('@') || !SENDER.test(a)) throw new Error(`gmail: vendors.${key}.senders must be email addresses`);
    if (domains.length + sendersOf.length === 0) throw new Error(`gmail: vendors.${key} needs domains or senders`);
    vendors[key] = { name: name.trim(), domains, senders: sendersOf };
  }
  // A bound sender is one whose mail is read.
  for (const b of Object.values(vendors)) for (const s of [...b.domains, ...b.senders]) if (!senders.includes(s)) senders.push(s);
  if (senders.length > 100) throw new Error('gmail: list between 1 and 100 senders');
  const alertFloor = fraction(o.alertFloor, 0.4, 'alertFloor');
  if (alertFloor > threshold) throw new Error('gmail: alertFloor must not be above threshold');
  return {
    senders,
    aliases,
    exclude: exclude.map((x) => slug(x)),
    vendors,
    threshold,
    alertFloor,
    lookbackDays: whole(o.lookbackDays, 30, 1, 365, 'lookbackDays'),
    overlapDays: whole(o.overlapDays, 2, 0, 30, 'overlapDays'),
    maxPages: whole(o.maxPages, 5, 1, 50, 'maxPages'),
    maxMessages: whole(o.maxMessages, 200, 1, 2000, 'maxMessages'),
    dedupeWindow: whole(o.dedupeWindow, 2000, 100, 20_000, 'dedupeWindow'),
    requireAuth: bool(o.requireAuth, true, 'requireAuth'),
    useClientSecret: bool(o.useClientSecret, true, 'useClientSecret'),
  };
}

export const hashId = (id: string, n: number) => createHash('sha256').update(id, 'utf8').digest('hex').slice(0, n);

/** The Gmail search for receipts from `senders` received after `afterMs`. */
export function fallbackQuery(senders: readonly string[], afterMs: number): string {
  return `from:(${senders.join(' OR ')}) (receipt OR invoice OR renewal OR overage) after:${Math.floor(afterMs / 1000)}`;
}

export function senderAllowed(domainOrAddress: { address: string; domain: string }, senders: readonly string[]): boolean {
  return senders.some((s) => (s.includes('@') ? domainOrAddress.address === s : domainMatches(domainOrAddress.domain, s)));
}

/**
 * RFC 8601 text as segments (split on `;`) of tokens (split on whitespace), read one character at a
 * time: comments (nested, with `\\` quoted-pairs) are dropped, and a quoted string (with `\\"`) is
 * one value — its `;`, `=` and spaces never split anything. `header.b="x; dkim=pass"` is one
 * property, not a passing DKIM result. An unclosed quote or comment, or a stray `)`, is null.
 */
export function tokenizeAuthResults(raw: string): string[][] | null {
  const segments: string[][] = [[]];
  let token = '';
  let inToken = false;
  let depth = 0;
  let quoted = false;
  const end = () => {
    if (inToken) segments.at(-1)!.push(token);
    token = '';
    inToken = false;
  };
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (depth > 0) {
      if (c === '\\') i++;
      else if (c === '(') depth++;
      else if (c === ')') depth--;
      continue;
    }
    if (quoted) {
      if (c === '\\') {
        if (i + 1 >= raw.length) return null;
        token += raw[++i];
      } else if (c === '"') quoted = false;
      else token += c;
      continue;
    }
    if (c === '"') {
      quoted = true;
      inToken = true;
    } else if (c === '(') {
      end();
      depth = 1;
    } else if (c === ')') return null;
    else if (c === ';') {
      end();
      segments.push([]);
    } else if (/\s/.test(c)) end();
    else {
      token += c;
      inToken = true;
    }
  }
  if (quoted || depth > 0) return null;
  end();
  return segments;
}

export interface AuthResults {
  authservId: string;
  results: Array<{ method: string; result: string; props: Record<string, string> }>;
}

/** One Authentication-Results header, parsed structurally by the tokenizer above; null if malformed. */
export function parseAuthResults(raw: string): AuthResults | null {
  if (raw.length > 8000) return null;
  const segments = tokenizeAuthResults(raw.toLowerCase());
  if (!segments) return null;
  // authserv-id, then an optional version: nothing else may share its segment.
  const [first = [], ...rest] = segments;
  if (first.length < 1 || first.length > 2 || !/^[a-z0-9.-]{1,253}$/.test(first[0]!) || (first[1] !== undefined && !/^\d{1,3}$/.test(first[1]))) return null;
  const results: AuthResults['results'] = [];
  for (const tokens of rest) {
    if (!tokens.length || (tokens.length === 1 && tokens[0] === 'none')) continue;
    const mr = /^([a-z0-9-]{1,32})(?:\/\d{1,3})?=([a-z]{1,16})$/.exec(tokens[0]!);
    if (!mr) continue;
    const props: Record<string, string> = {};
    for (const t of tokens.slice(1)) {
      const pm = /^([a-z]{1,16}\.[a-z0-9-]{1,32})=([^]{1,512})$/.exec(t);
      if (pm && !(pm[1]! in props)) props[pm[1]!] = pm[2]!;
    }
    results.push({ method: mr[1]!, result: mr[2]!, props });
  }
  return { authservId: first[0]!, results };
}

/**
 * True when the TOPMOST Authentication-Results header (the one Gmail's own server added on
 * receipt; anything below it may have come with the message) is Gmail's — authserv-id exactly
 * `mx.google.com` — and says DMARC passed for the From domain, or DKIM passed with a signing
 * domain aligned with it.
 */
export function authenticated(results: readonly string[], domain: string): boolean {
  const top = results[0];
  if (typeof top !== 'string') return false;
  const ar = parseAuthResults(top);
  if (!ar || ar.authservId !== 'mx.google.com') return false;
  const aligned = (d: string | undefined) => {
    const x = (d ?? '').replace(/^.*@/, '');
    return /^[a-z0-9.-]{1,253}$/.test(x) && x.includes('.') && (domainMatches(domain, x) || domainMatches(x, domain));
  };
  for (const r of ar.results) {
    if (r.result !== 'pass') continue;
    if (r.method === 'dmarc' && aligned(r.props['header.from'])) return true;
    if (r.method === 'dkim' && (aligned(r.props['header.d']) || aligned(r.props['header.i']))) return true;
  }
  return false;
}

// ---- Gmail message JSON ----

interface GmailHeader {
  name?: unknown;
  value?: unknown;
}
interface GmailPart {
  mimeType?: unknown;
  headers?: unknown;
  body?: { data?: unknown; size?: unknown };
  parts?: unknown;
}
interface GmailMessage {
  id?: unknown;
  labelIds?: unknown;
  internalDate?: unknown;
  sizeEstimate?: unknown;
  payload?: GmailPart;
}

const SKIP_LABELS = new Set(['SPAM', 'TRASH', 'DRAFT', 'SENT', 'CHAT']);
const MAX_PART_DATA = 1024 * 1024;
const MAX_PARTS = 64;

export function headerValues(m: GmailMessage, name: string): string[] {
  const hs = Array.isArray(m.payload?.headers) ? (m.payload!.headers as GmailHeader[]) : [];
  const want = name.toLowerCase();
  return hs.filter((h) => typeof h?.name === 'string' && h.name.toLowerCase() === want && typeof h.value === 'string').map((h) => h.value as string);
}

/** The first text/plain and text/html parts, decoded, walking at most 64 parts 8 levels deep. */
export function messageParts(m: GmailMessage): { plain?: string; html?: string } {
  const out: { plain?: string; html?: string } = {};
  let seen = 0;
  const walk = (p: GmailPart | undefined, depth: number) => {
    if (!p || typeof p !== 'object' || depth > 8 || ++seen > MAX_PARTS) return;
    const type = typeof p.mimeType === 'string' ? p.mimeType.toLowerCase() : '';
    const data = p.body?.data;
    if (typeof data === 'string' && data.length <= MAX_PART_DATA && (type === 'text/plain' || type === 'text/html')) {
      const decoded = Buffer.from(data, 'base64url').toString('utf8');
      if (type === 'text/plain' && out.plain === undefined) out.plain = decoded;
      if (type === 'text/html' && out.html === undefined) out.html = decoded;
    }
    if (Array.isArray(p.parts)) for (const c of p.parts as GmailPart[]) walk(c, depth + 1);
  };
  walk(m.payload, 0);
  return out;
}

/** The UTC day a message was received (Gmail's internalDate), or null. */
export function receivedDay(m: GmailMessage): string | null {
  const ms = num(m.internalDate);
  if (ms === null || ms <= 0) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

// ---- subscriptions ----

const norm = (s: string) =>
  s
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

export const isCancelled = (r: Row) => /cancel/i.test(text(r.Status)) || /cancel/i.test(text(r.Decision));

export type Match = { row: Row; how: 'key' | 'name' } | { ambiguous: Row[] } | null;

/**
 * The one Fixed Subscriptions row a receipt belongs to: by its Sync key (`sub:<vendor>`), else by
 * name or alias — the whole name first, then its first word ("Vercel Pro" is Vercel). Several
 * equally good rows are ambiguous, and match nothing.
 */
export const canonicalKey = (row: Row) => text(row['Sync key']).trim().toLowerCase();

export function matchSubscription(rows: readonly Row[], r: Pick<ParsedReceipt, 'vendor' | 'vendorSlug'>, aliases: Record<string, string[]>): Match {
  const m = matchOne(rows, r, aliases);
  if (!m || 'ambiguous' in m) return m;
  // A row sharing its Sync key with another is ambiguous however it matched: either could be meant.
  const key = canonicalKey(m.row);
  if (key) {
    const same = rows.filter((row) => canonicalKey(row) === key);
    if (same.length > 1) return { ambiguous: same };
  }
  return m;
}

function matchOne(rows: readonly Row[], r: Pick<ParsedReceipt, 'vendor' | 'vendorSlug'>, aliases: Record<string, string[]>): Match {
  const byKey = rows.filter((row) => canonicalKey(row) === `sub:${r.vendorSlug}`);
  if (byKey.length === 1) return { row: byKey[0]!, how: 'key' };
  if (byKey.length > 1) return { ambiguous: byKey };
  const names = new Set([r.vendor, r.vendorSlug, ...(aliases[r.vendorSlug] ?? [])].map(norm).filter((n) => n.length >= 2));
  // A row whose Sync key names another vendor is that vendor's, whatever its Name says: never
  // matched by name ("Vercel" rekeyed to sub:linear is Linear's row now).
  const ownKeys = new Set([r.vendorSlug, ...(aliases[r.vendorSlug] ?? [])].map((n) => `sub:${slug(n)}`));
  const free = rows.filter((row) => !canonicalKey(row) || ownKeys.has(canonicalKey(row)));
  const fields = (row: Row) => [row.Name, row.Vendor, row.Provider].map(text).filter(Boolean);
  const exact = free.filter((row) => fields(row).some((f) => names.has(norm(f))));
  if (exact.length === 1) return { row: exact[0]!, how: 'name' };
  if (exact.length > 1) return { ambiguous: exact };
  const first = free.filter((row) => fields(row).some((f) => names.has(norm(f.split(/[\s·\-–—:(/]+/)[0] ?? ''))));
  if (first.length === 1) return { row: first[0]!, how: 'name' };
  if (first.length > 1) return { ambiguous: first };
  return null;
}

/** The next renewal after a charge on `day`, for a known cycle (month ends clamp: Jan 31 → Feb 28). */
export function nextRenewal(day: string, cycle: BillingCycle): string {
  if (cycle === 'weekly') return addDays(day, 7);
  const months = cycle === 'yearly' ? 12 : cycle === 'quarterly' ? 3 : 1;
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const month = `${ny}-${String(nm).padStart(2, '0')}`;
  return `${month}-${String(Math.min(d, daysInMonth(month))).padStart(2, '0')}`;
}

const CYCLE_LABEL: Record<BillingCycle, string> = { monthly: 'Monthly', yearly: 'Yearly', quarterly: 'Quarterly', weekly: 'Weekly' };

export interface Handled {
  msgId: string;
  receipt: ParsedReceipt;
  /** The sender is bound to this vendor in the `vendors` config (receipt.vendor is already the bound one). */
  bound?: boolean;
  /** Gmail's own Authentication-Results passed for the From domain. Without it nothing is written. */
  authVerified?: boolean;
}

/** An update-only write to one subscription row, by its id, with what it was planned against. */
export interface SubscriptionUpdate {
  id: string;
  values: Record<string, Cell>;
  /** The receipt's day: the row's Last charged must not be newer when it is written. */
  day: string;
  vendor: string;
  vendorSlug: string;
}

/** Which subscription row a ledger row was planned against, to confirm it again before writing. */
export interface LedgerLink {
  key: string;
  msgId: string;
  rowId: string;
  vendor: string;
  vendorSlug: string;
}

export interface Plan {
  ledger: Array<{ key: string } & Record<string, Cell>>;
  links: LedgerLink[];
  subscriptions: SubscriptionUpdate[];
  alerts: Array<{ key: string; title: string; body: string; severity: 'info' | 'warn' }>;
}

/** The vendor a sender is bound to in the config: an exact address first, then the longest domain. */
export function bindingFor(sender: { address: string; domain: string }, vendors: Record<string, VendorBinding>): { slug: string; name: string } | null {
  for (const [s, b] of Object.entries(vendors)) if (b.senders.includes(sender.address)) return { slug: s, name: b.name };
  let best: { slug: string; name: string; len: number } | null = null;
  for (const [s, b] of Object.entries(vendors)) {
    for (const d of b.domains) if (domainMatches(sender.domain, d) && (!best || d.length > best.len)) best = { slug: s, name: b.name, len: d.length };
  }
  return best ? { slug: best.slug, name: best.name } : null;
}

const shown = (r: ParsedReceipt) => (r.amount !== null && r.currency ? ` for ${money(r.kind === 'refund' ? -r.amount : r.amount, r.currency)}` : '');

/**
 * What a batch of parsed receipts writes: ledger rows, subscription updates (latest charge per row,
 * never older than what the row already says) and alerts. Pure, so it is tested without a network.
 */
export function planWrites(handled: readonly Handled[], roster: readonly Row[], cfg: GmailConfig): Plan {
  const plan: Plan = { ledger: [], links: [], subscriptions: [], alerts: [] };
  const latest = new Map<string, SubscriptionUpdate>();
  const sorted = [...handled].sort((a, b) => a.receipt.date.localeCompare(b.receipt.date) || a.msgId.localeCompare(b.msgId));
  for (const { msgId, receipt: r, bound, authVerified } of sorted) {
    if (cfg.exclude.includes(r.vendorSlug)) continue;
    const id12 = hashId(msgId, 12);
    const untracked = (why: string) => {
      if (r.confidence < cfg.alertFloor) return;
      plan.alerts.push({
        key: `untracked:${hashId(msgId, 16)}`,
        title: `Untracked ${r.kind === 'refund' ? 'refund' : 'charge'}: ${r.vendor}`,
        body: `A ${r.kind === 'refund' ? 'refund' : 'receipt'} from ${r.vendor} (${r.senderDomain}) on ${r.date}${shown(r)} ${why}.`,
        severity: 'info',
      });
    };
    if (r.amount === null || !r.currency) {
      untracked('had no amount we could read');
      continue;
    }
    // With requireAuth off, unauthenticated mail is still read — but only ever alerts.
    if (authVerified !== true) {
      untracked('was not authenticated by Gmail (DKIM/DMARC), so it was not recorded');
      continue;
    }
    // Who the vendor is must come from a verified own domain or an explicit binding — never from a
    // display name or a merchant a shared billing host names. Alert only, whatever the confidence.
    if (!r.verifiedVendor && !bound) {
      untracked(`comes from a sender (${r.senderDomain}) that is not bound to a vendor, so it was not recorded. Bind it under vendors in the gmail config if it is yours`);
      continue;
    }
    if (r.confidence < cfg.threshold) {
      untracked(`was read with low confidence (${Math.round(r.confidence * 100)}%), so it was not recorded`);
      continue;
    }
    const m = matchSubscription(roster, r, cfg.aliases);
    if (!m) {
      untracked('is not in Fixed Subscriptions. Add it there if it is a recurring cost');
      continue;
    }
    if ('ambiguous' in m) {
      untracked(`matches ${m.ambiguous.length} rows of Fixed Subscriptions. Add an alias for it in the gmail config`);
      continue;
    }
    const row = m.row;
    const signed = r.kind === 'refund' ? -r.amount : r.amount;
    const ledger: { key: string } & Record<string, Cell> = {
      key: `led:gmail:${r.vendorSlug}:${r.date}:${id12}`,
      Name: `${r.vendor} · ${r.date}${r.kind === 'refund' ? ' (refund)' : ''}`,
      Date: r.date,
      Provider: r.vendor,
      Account: 'gmail',
      Product: r.kind === 'refund' ? 'refund' : 'subscription',
      Amount: round2(signed),
      Currency: r.currency,
      Source: 'gmail',
    };
    if (r.invoiceId) ledger.Invoice = r.invoiceId;
    plan.ledger.push(ledger);
    plan.links.push({ key: ledger.key, msgId, rowId: row.id, vendor: r.vendor, vendorSlug: r.vendorSlug });
    if (r.kind === 'refund') continue;
    if (isCancelled(row)) {
      plan.alerts.push({
        key: `charged-after-cancel:${hashId(msgId, 16)}`,
        title: `${r.vendor} charged a cancelled subscription`,
        body: `A receipt from ${r.vendor} on ${r.date}${shown(r)} matches "${text(row.Name).slice(0, 60) || r.vendor}", which is marked cancelled. Check that it really was cancelled.`,
        severity: 'warn',
      });
      continue;
    }
    // Monotonic: an older receipt (or one replayed) never moves Last charged back. Rows are
    // written by their id (keyed or not), update-only.
    const have = dayOfCell(row['Last charged']);
    const prior = latest.get(row.id);
    if ((have && r.date < have) || (prior && r.date < prior.day)) continue;
    const values: Record<string, Cell> = { 'Last charged': r.date, Amount: round2(r.amount), Currency: r.currency };
    if (r.billingCycle) {
      values['Renews on'] = nextRenewal(r.date, r.billingCycle);
      if (!text(row.Billing)) values.Billing = CYCLE_LABEL[r.billingCycle];
    }
    latest.set(row.id, { id: row.id, values, day: r.date, vendor: r.vendor, vendorSlug: r.vendorSlug });
  }
  plan.subscriptions = [...latest.values()];
  return plan;
}

/**
 * The planned updates that still hold against `fresh` (the roster read again just before writing):
 * the row still exists, the receipt still matches exactly it (not rekeyed away, no duplicate key
 * since), it is not cancelled, and its Last charged is not newer than the receipt.
 */
export function stillValid(updates: readonly SubscriptionUpdate[], fresh: readonly Row[], aliases: Record<string, string[]>): { ok: SubscriptionUpdate[]; dropped: Record<string, number> } {
  const ok: SubscriptionUpdate[] = [];
  const dropped: Record<string, number> = {};
  const drop = (why: string) => (dropped[why] = (dropped[why] ?? 0) + 1);
  for (const u of updates) {
    const row = fresh.find((r) => r.id === u.id);
    if (!row) {
      drop('gone');
      continue;
    }
    const m = matchSubscription(fresh, { vendor: u.vendor, vendorSlug: u.vendorSlug }, aliases);
    if (!m || 'ambiguous' in m || m.row.id !== u.id) {
      drop(m && 'ambiguous' in m ? 'ambiguous' : 'no-longer-matches');
      continue;
    }
    if (isCancelled(row)) {
      drop('cancelled');
      continue;
    }
    const have = dayOfCell(row['Last charged']);
    if (have && have > u.day) {
      drop('newer');
      continue;
    }
    ok.push(u);
  }
  return { ok, dropped };
}

/**
 * The ledger rows whose subscription match still holds against `fresh` (the roster read again just
 * before anything is written): the same row, by itself — not gone, rekeyed away or duplicated.
 * The rest are written to neither sink.
 */
export function confirmLinks(links: readonly LedgerLink[], fresh: readonly Row[], aliases: Record<string, string[]>): { ok: Set<string>; lost: LedgerLink[] } {
  const ok = new Set<string>();
  const lost: LedgerLink[] = [];
  for (const l of links) {
    const m = matchSubscription(fresh, { vendor: l.vendor, vendorSlug: l.vendorSlug }, aliases);
    if (m && !('ambiguous' in m) && m.row.id === l.rowId) ok.add(l.key);
    else lost.push(l);
  }
  return { ok, lost };
}

/**
 * A cell as `query` read it, as a precondition: a value or a date (`{ start, end }`) as it is,
 * anything else (a shape no column the sidecar expects on holds) as null, which cannot match it,
 * so the write is a conflict and nothing is written.
 */
export function asExpected(v: unknown): ExpectValue {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return v;
  if (Array.isArray(v)) return v.every((x) => typeof x === 'string') ? (v as string[]) : null;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const end = o.end;
    if (typeof o.start === 'string' && Object.keys(o).every((k) => k === 'start' || k === 'end') && (end === undefined || end === null || typeof end === 'string')) {
      return end === undefined ? { start: o.start } : { start: o.start, end };
    }
  }
  return null;
}

/** Attempts at a subscription update whose row changed under it, the first included. */
const UPDATE_ATTEMPTS = 2;

/**
 * Writes the planned subscription updates by row id, update-only (a row deleted meanwhile is never
 * recreated), each only if its row still says what `fresh` said: krnl-serve checks `expect` in the
 * same write and answers `conflict` otherwise, writing nothing. A conflicted row is read again and
 * decided again (`stillValid`), at most UPDATE_ATTEMPTS times in all; one still conflicting after
 * that is skipped and logged, and its receipt's ledger row stays as written.
 */
async function updateSubscriptions(ctx: SyncContext<GmailConfig>, planned: SubscriptionUpdate[], fresh: readonly Row[], aliases: Record<string, string[]>): Promise<number> {
  let updated = 0;
  let todo = planned;
  let roster = fresh;
  for (let attempt = 1; todo.length; attempt++) {
    const byId = new Map(roster.map((r) => [r.id, r]));
    const r = await ctx.rows('subscriptions').update(
      todo.map((u) => {
        const row = byId.get(u.id)!;
        const values = { ...u.values };
        // Billing is filled only while it is empty: one a person set meanwhile stays theirs.
        if ('Billing' in values && text(row.Billing)) delete values.Billing;
        // Status and Decision too: a person cancelling it after the read refuses the write
        // (`conflict`), and the read again drops it (`stillValid`: cancelled).
        const expect: Record<string, ExpectValue> = {
          Name: asExpected(row.Name),
          'Sync key': asExpected(row['Sync key']),
          'Last charged': asExpected(row['Last charged']),
          Status: asExpected(row.Status),
          Decision: asExpected(row.Decision),
        };
        if ('Billing' in values) expect.Billing = null;
        return { id: u.id, values, expect };
      }),
    );
    updated += r.updated;
    if (r.missing.length) ctx.log('Skipped subscription rows that are gone', { rows: r.missing.length });
    // A refused precondition is the sidecar's bug, logged by the sink: never retried.
    if (r.refused.length) ctx.log('Skipped subscription rows whose precondition krnl-serve refused', { rows: r.refused.length });
    if (!r.conflicts.length) break;
    if (attempt >= UPDATE_ATTEMPTS) {
      ctx.log('Skipped subscription rows that kept changing while syncing', { rows: r.conflicts.length });
      break;
    }
    // Read again and decide again: the row may now be newer, cancelled, rekeyed or gone.
    roster = await ctx.query('subscriptions');
    const conflicted = new Set(r.conflicts);
    const again = stillValid(todo.filter((u) => conflicted.has(u.id)), roster, aliases);
    if (Object.keys(again.dropped).length) ctx.log('Skipped subscription updates that no longer hold', again.dropped);
    todo = again.ok;
  }
  return updated;
}

// ---- the stream ----

class GmailHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'GmailHttpError';
  }
}

type Ctx = SyncContext<GmailConfig>;

async function gmailGet(ctx: Ctx, tokens: GoogleTokenSource, req: TokenRequest, path: string, what: string): Promise<unknown> {
  const res = await googleFetch(ctx, tokens, req, `${GMAIL_API}/${path}`);
  if (!res.ok) {
    // The status only: an upstream error body is the upstream's to fill.
    await discardBody(res);
    const hint = res.status === 401 ? ' (run `krnl-connectors oauth google --scopes gmail` again)' : res.status === 403 ? ' (check that the Gmail API is enabled and gmail.readonly was granted)' : '';
    throw new GmailHttpError(`Gmail ${what} answered ${res.status}${hint}`, res.status);
  }
  const body = await jsonOf(res, `Gmail ${what}`);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error(`Gmail ${what} answered something unexpected`);
  return body;
}

/** One page of history from `start`: the added message ids, the next page token (null: none) and the mailbox position. */
async function historyPage(
  ctx: Ctx,
  tokens: GoogleTokenSource,
  req: TokenRequest,
  start: string,
  pageToken: string | undefined,
): Promise<{ ids: string[]; next: string | null; historyId?: string } | 'expired'> {
  const q = new URLSearchParams({ startHistoryId: start, historyTypes: 'messageAdded', maxResults: '100' });
  if (pageToken) q.set('pageToken', pageToken);
  let body: Record<string, unknown>;
  try {
    body = (await gmailGet(ctx, tokens, req, `history?${q}`, 'history')) as Record<string, unknown>;
  } catch (e) {
    if (e instanceof GmailHttpError && e.status === 404) return 'expired';
    throw e;
  }
  const ids: string[] = [];
  for (const h of Array.isArray(body.history) ? (body.history as Array<Record<string, unknown>>) : []) {
    for (const added of Array.isArray(h?.messagesAdded) ? (h.messagesAdded as Array<{ message?: { id?: unknown; labelIds?: unknown } }>) : []) {
      const id = added?.message?.id;
      const labels = Array.isArray(added?.message?.labelIds) ? (added.message!.labelIds as unknown[]) : [];
      if (typeof id === 'string' && MSG_ID.test(id) && !labels.some((l) => typeof l === 'string' && SKIP_LABELS.has(l))) ids.push(id);
    }
  }
  const next = typeof body.nextPageToken === 'string' && PAGE_TOKEN.test(body.nextPageToken) ? body.nextPageToken : null;
  if (next !== null && next === pageToken) throw new Error('Gmail history paged without advancing');
  const historyId = typeof body.historyId === 'string' && HISTORY_ID.test(body.historyId) ? body.historyId : undefined;
  return { ids: [...new Set(ids)], next, ...(historyId ? { historyId } : {}) };
}

/** One page of a message search. */
async function searchPage(ctx: Ctx, tokens: GoogleTokenSource, req: TokenRequest, query: string, pageToken: string | undefined): Promise<{ ids: string[]; next: string | null }> {
  const q = new URLSearchParams({ q: query, maxResults: '100' });
  if (pageToken) q.set('pageToken', pageToken);
  const body = (await gmailGet(ctx, tokens, req, `messages?${q}`, 'search')) as Record<string, unknown>;
  const ids: string[] = [];
  for (const m of Array.isArray(body.messages) ? (body.messages as Array<{ id?: unknown }>) : []) {
    if (typeof m?.id === 'string' && MSG_ID.test(m.id)) ids.push(m.id);
  }
  const next = typeof body.nextPageToken === 'string' && PAGE_TOKEN.test(body.nextPageToken) ? body.nextPageToken : null;
  if (next !== null && next === pageToken) throw new Error('Gmail search paged without advancing');
  return { ids: [...new Set(ids)], next };
}

async function readMessage(ctx: Ctx, tokens: GoogleTokenSource, req: TokenRequest, id: string): Promise<{ handled: Handled | null; reason?: string }> {
  const fetchMsg = async (format: string) => {
    try {
      return (await gmailGet(ctx, tokens, req, `messages/${id}?${format}`, 'message')) as GmailMessage;
    } catch (e) {
      if (e instanceof GmailHttpError && e.status === 404) return null; // deleted since it was listed
      throw e;
    }
  };
  const meta = await fetchMsg('format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Authentication-Results');
  if (!meta) return { handled: null, reason: 'gone' };
  const labels = Array.isArray(meta.labelIds) ? (meta.labelIds as unknown[]) : [];
  if (labels.some((l) => typeof l === 'string' && SKIP_LABELS.has(l))) return { handled: null, reason: 'label' };
  // Exactly one From (RFC 5322 §3.6): with two, a mail client may show the other one.
  const froms = headerValues(meta, 'From');
  if (froms.length !== 1) return { handled: null, reason: 'sender' };
  const sender = parseFrom(froms[0]!);
  if (!sender || !senderAllowed(sender, ctx.config.senders)) return { handled: null, reason: 'sender' };
  const authVerified = authenticated(headerValues(meta, 'Authentication-Results'), sender.domain);
  if (ctx.config.requireAuth && !authVerified) return { handled: null, reason: 'unauthenticated' };
  const size = num(meta.sizeEstimate);
  if (size !== null && size > 4 * 1024 * 1024) return { handled: null, reason: 'size' };
  const full = await fetchMsg('format=full');
  if (!full) return { handled: null, reason: 'gone' };
  const date = receivedDay(full) ?? receivedDay(meta);
  if (!date || !isDay(date)) return { handled: null, reason: 'date' };
  const fullFroms = headerValues(full, 'From');
  const from = fullFroms[0] ?? '';
  // The sender checked above is the one bound: the full fetch must agree with the metadata.
  const fullSender = fullFroms.length === 1 ? parseFrom(from) : null;
  if (!fullSender || fullSender.address !== sender.address) return { handled: null, reason: 'sender' };
  const receipt = parseReceipt({ from, subject: headerValues(full, 'Subject')[0] ?? '', date, text: bodyText(messageParts(full)) });
  if (!receipt) return { handled: null, reason: 'not-a-receipt' };
  const binding = bindingFor(sender, ctx.config.vendors);
  if (binding) return { handled: { msgId: id, receipt: { ...receipt, vendor: binding.name, vendorSlug: binding.slug }, bound: true, authVerified } };
  return { handled: { msgId: id, receipt, authVerified } };
}

const MAX_PENDING_IDS = 500;
const validIso = (v: unknown): string | undefined => (typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v)) ? v : undefined);
const validIds = (v: unknown): string[] | null => (Array.isArray(v) && v.length <= MAX_PENDING_IDS && v.every((x) => typeof x === 'string' && MSG_ID.test(x)) ? [...(v as string[])] : null);
const validToken = (v: unknown): string | null | undefined | false => (v === undefined ? undefined : v === null ? null : typeof v === 'string' && PAGE_TOKEN.test(v) ? v : false);

/** A stored history backlog, if it is well formed. */
function loadPendingHistory(v: unknown): PendingHistory | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const ids = validIds(o.pendingIds);
  const token = validToken(o.pageToken);
  if (typeof o.startHistoryId !== 'string' || !HISTORY_ID.test(o.startHistoryId) || !ids || token === false) return undefined;
  const next = typeof o.nextHistoryId === 'string' && HISTORY_ID.test(o.nextHistoryId) ? o.nextHistoryId : undefined;
  const nextAt = next ? validIso(o.nextCapturedAt) : undefined;
  return { startHistoryId: o.startHistoryId, ...(token !== undefined ? { pageToken: token } : {}), ...(next ? { nextHistoryId: next } : {}), ...(nextAt ? { nextCapturedAt: nextAt } : {}), pendingIds: ids };
}

/** A stored search backlog, if it is well formed and still the search this config asks for. */
function loadPendingSearch(v: unknown, cfg: GmailConfig): PendingSearch | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const ids = validIds(o.pendingIds);
  const token = validToken(o.pageToken);
  if (typeof o.afterEpoch !== 'number' || !Number.isSafeInteger(o.afterEpoch) || o.afterEpoch < 0 || !ids || token === false) return undefined;
  // The senders changed: a page token of the old query means nothing for the new one.
  if (o.query !== fallbackQuery(cfg.senders, o.afterEpoch * 1000)) return undefined;
  const target = typeof o.targetHistoryId === 'string' && HISTORY_ID.test(o.targetHistoryId) ? o.targetHistoryId : undefined;
  const capturedAt = target ? validIso(o.capturedAt) : undefined;
  return { query: o.query as string, afterEpoch: o.afterEpoch, ...(token !== undefined ? { pageToken: token } : {}), ...(target ? { targetHistoryId: target, ...(capturedAt ? { capturedAt } : {}) } : {}), pendingIds: ids };
}

async function syncReceipts(ctx: Ctx, tokens: GoogleTokenSource): Promise<void> {
  const cfg = ctx.config;
  const req: TokenRequest = { connector: 'gmail', scopes: [GMAIL_SCOPE], useClientSecret: cfg.useClientSecret };
  const prior = (await ctx.cursor.get<GmailCursor>()) ?? {};
  const seen = (prior.seen ?? []).filter((h) => typeof h === 'string' && /^[0-9a-f]{24}$/.test(h));
  const seenSet = new Set(seen);
  const watermark = prior.historyId && HISTORY_ID.test(prior.historyId) ? prior.historyId : undefined;
  const capturedAt = watermark ? validIso(prior.historyCapturedAt) : undefined;

  let ph = loadPendingHistory(prior.pendingHistory);
  let ps = ph ? undefined : loadPendingSearch(prior.pendingSearch, cfg);
  const newSearch = async (carry: string[]): Promise<PendingSearch> => {
    // The mailbox position first, so mail arriving during the search is in the next history read.
    const profile = (await gmailGet(ctx, tokens, req, 'profile', 'profile')) as { historyId?: unknown };
    const target = typeof profile.historyId === 'string' && HISTORY_ID.test(profile.historyId) ? profile.historyId : undefined;
    // From when the watermark was READ (minus the overlap), never from when that run finished: a
    // backlog that took days to read must not hide the mail that arrived while it was read. A
    // watermark without its capture time (an older cursor) searches the whole lookback.
    const snap = capturedAt ? Date.parse(capturedAt) : NaN;
    const after = Number.isFinite(snap) ? Math.max(snap - cfg.overlapDays * DAY_MS, ctx.now.getTime() - cfg.lookbackDays * DAY_MS) : ctx.now.getTime() - cfg.lookbackDays * DAY_MS;
    const afterEpoch = Math.max(0, Math.floor(after / 1000));
    const at = ctx.now.toISOString();
    return { query: fallbackQuery(cfg.senders, afterEpoch * 1000), afterEpoch, ...(target ? { targetHistoryId: target, capturedAt: at } : {}), pendingIds: carry };
  };
  if (!ph && !ps) {
    if (watermark) ph = { startHistoryId: watermark, pendingIds: [] };
    else ps = await newSearch([]);
  }

  let budget = cfg.maxMessages;
  let pages = 0;
  const handled: Handled[] = [];
  const skipped: Record<string, number> = {};
  const done: string[] = [];
  const doneSet = new Set<string>();
  const visit = async (id: string) => {
    const h = hashId(id, 24);
    if (seenSet.has(h) || doneSet.has(h)) return;
    budget--;
    const { handled: one, reason } = await readMessage(ctx, tokens, req, id);
    doneSet.add(h);
    done.push(h);
    if (one) handled.push(one);
    else skipped[reason ?? 'other'] = (skipped[reason ?? 'other'] ?? 0) + 1;
  };

  // Work the backlog: the rest of the current page first, then further pages, within the caps.
  let exhausted = false;
  let mode: 'history' | 'search' = ph ? 'history' : 'search';
  if (ph) {
    for (;;) {
      while (ph.pendingIds.length && budget > 0) await visit(ph.pendingIds.shift()!);
      if (ph.pendingIds.length) break;
      if (ph.pageToken === null) {
        exhausted = true;
        break;
      }
      if (pages >= cfg.maxPages || budget <= 0) break;
      const page = await historyPage(ctx, tokens, req, ph.startHistoryId, ph.pageToken);
      pages++;
      if (page === 'expired') {
        ctx.log('Gmail history id expired: searching instead');
        ps = await newSearch(ph.pendingIds);
        ph = undefined;
        mode = 'search';
        break;
      }
      ph.pendingIds = page.ids;
      ph.pageToken = page.next;
      if (!ph.nextHistoryId && page.historyId) {
        ph.nextHistoryId = page.historyId;
        ph.nextCapturedAt = ctx.now.toISOString();
      }
    }
  }
  if (ps) {
    for (;;) {
      while (ps.pendingIds.length && budget > 0) await visit(ps.pendingIds.shift()!);
      if (ps.pendingIds.length) break;
      if (ps.pageToken === null) {
        exhausted = true;
        break;
      }
      if (pages >= cfg.maxPages || budget <= 0) break;
      const page = await searchPage(ctx, tokens, req, ps.query, ps.pageToken);
      pages++;
      ps.pendingIds = page.ids;
      ps.pageToken = page.next;
    }
  }

  let plan: Plan = { ledger: [], links: [], subscriptions: [], alerts: [] };
  let updated = 0;
  if (handled.length) {
    plan = planWrites(handled, await ctx.query('subscriptions'), cfg);
    if (plan.ledger.length || plan.subscriptions.length) {
      // Validate against the roster read again BEFORE either sink is written: a receipt whose row
      // was deleted, rekeyed away or duplicated meanwhile writes neither its ledger row nor its
      // subscription update, and alerts instead.
      const fresh = await ctx.query('subscriptions');
      const { ok: keep, lost } = confirmLinks(plan.links, fresh, cfg.aliases);
      const lostRows = new Set(lost.map((l) => l.rowId));
      for (const l of lost) {
        plan.alerts.push({
          key: `untracked:${hashId(l.msgId, 16)}`,
          title: `Untracked charge: ${l.vendor}`,
          body: `A receipt from ${l.vendor} matched a Fixed Subscriptions row that was changed, removed or duplicated while syncing, so it was not recorded. Check the row and its Sync key.`,
          severity: 'warn',
        });
      }
      plan.ledger = plan.ledger.filter((l) => keep.has(l.key));
      const { ok, dropped } = stillValid(
        plan.subscriptions.filter((u) => !lostRows.has(u.id)),
        fresh,
        cfg.aliases,
      );
      if (Object.keys(dropped).length) ctx.log('Skipped subscription updates that no longer hold', dropped);
      if (plan.ledger.length) await ctx.rows('expenses').upsert(plan.ledger);
      if (ok.length) updated = await updateSubscriptions(ctx, ok, fresh, cfg.aliases);
    }
    for (const a of plan.alerts) await ctx.alert.emit(a);
  }

  const next: GmailCursor = {
    seen: [...seen.filter((h) => !doneSet.has(h)), ...done].slice(-cfg.dedupeWindow),
  };
  if (exhausted) {
    // The backlog is done: only now does the watermark move.
    const mark = mode === 'history' ? (ph?.nextHistoryId ?? ph?.startHistoryId) : ps?.targetHistoryId;
    const markAt = mode === 'history' ? (ph?.nextHistoryId ? ph.nextCapturedAt : capturedAt) : ps?.capturedAt;
    if (mark) next.historyId = mark;
    if (mark && markAt) next.historyCapturedAt = markAt;
    next.lastSyncedAt = ctx.now.toISOString();
  } else {
    if (mode === 'history' && watermark) {
      next.historyId = watermark;
      if (capturedAt) next.historyCapturedAt = capturedAt;
    }
    if (prior.lastSyncedAt) next.lastSyncedAt = prior.lastSyncedAt;
    if (mode === 'history' && ph) next.pendingHistory = ph;
    if (mode === 'search' && ps) next.pendingSearch = ps;
  }
  ctx.cursor.set(next);
  ctx.log('Synced Gmail receipts', {
    mode,
    pages,
    messages: done.length,
    receipts: handled.length,
    ledger: plan.ledger.length,
    subscriptions: updated,
    alerts: plan.alerts.length,
    skipped,
    more: !exhausted,
  });
}

export function createGmailConnector(opts: { tokens?: GoogleTokenSource } = {}): Connector<GmailConfig> {
  const tokens = opts.tokens ?? new GoogleTokenSource();
  return defineConnector<GmailConfig>({
    id: 'gmail',
    secrets: GOOGLE_SECRETS,
    hosts: ['gmail.googleapis.com', GOOGLE_TOKEN_HOST],
    config: parseGmailConfig,
    streams: {
      receipts: {
        every: '30m',
        onWake: true,
        sync: (ctx) => syncReceipts(ctx, tokens),
      },
    },
  });
}

export const gmailConnector = createGmailConnector();
