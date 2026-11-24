// Gmail: receipts and invoices from billing senders you allow, read-only (`gmail.readonly`), parsed
// deterministically (gmail-parsers.ts) into the burn tracker.
//
// - Incremental: the cursor keeps Gmail's `historyId`; each run pages `users/me/history` from it
//   (a bounded number of pages, continuing next run). On a cold start, or once Gmail has expired the
//   history id (404), it searches instead: `from:(<allowlist>) (receipt OR invoice OR renewal OR
//   overage) after:<cursor − 2 days>`.
// - Only mail from an allowed sender is read in full, and only if Gmail's own Authentication-Results
//   say DKIM or DMARC passed for that sender's domain, so a spoofed "billing@vercel.com" counts for
//   nothing. Spam, trash, drafts and sent mail are skipped.
// - Message ids already handled are remembered as truncated SHA-256 hashes in a bounded rolling
//   window. Nothing from a message — no address, no subject, no body — is stored in state.db, and
//   only the parsed vendor, amount, currency, date, cycle and invoice number reach KRNL OS.
// - A receipt whose vendor matches one row of Fixed Subscriptions (by name, alias or Sync key) with
//   confidence ≥ `threshold` lands in `expenses` as `led:gmail:<vendor>:<day>:<sha256(id)[:12]>`, and
//   updates that row's Last charged / Amount / Currency / Renews on — never moving Last charged back,
//   and never touching Owner, Decision, Hard cap or Notes. Anything else is an alert
//   (`untracked:<sha256(id)[:16]>`); a subscription row is never created.

import { createHash } from 'node:crypto';
import { defineConnector, type Cell, type Connector, type Row, type SyncContext } from '../sdk.js';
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
  /** Least confidence for a receipt to be written. */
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

export interface GmailCursor {
  historyId?: string;
  /** A history page to continue from, when the last run stopped at its page cap. */
  pageToken?: string | null;
  lastSyncedAt?: string;
  /** Truncated SHA-256 hashes of message ids already handled, oldest first. */
  seen?: string[];
}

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
  const threshold = fraction(o.threshold, 0.7, 'threshold');
  const alertFloor = fraction(o.alertFloor, 0.4, 'alertFloor');
  if (alertFloor > threshold) throw new Error('gmail: alertFloor must not be above threshold');
  return {
    senders,
    aliases,
    exclude: exclude.map((x) => slug(x)),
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
 * True when one of Gmail's Authentication-Results headers says DMARC passed for the From domain,
 * or DKIM passed with a signing domain aligned with it.
 */
export function authenticated(results: readonly string[], domain: string): boolean {
  const aligned = (d: string) => domainMatches(domain, d) || domainMatches(d, domain);
  for (const raw of results) {
    const h = (raw.length > 4000 ? raw.slice(0, 4000) : raw).toLowerCase();
    // Only Google's own verdict counts: anything the sender wrote into the message is ignored.
    if (!/^\s*mx\.google\.com\b/.test(h)) continue;
    for (const m of h.matchAll(/\bdmarc=pass\b[^;]{0,400}?header\.from=([a-z0-9.-]{1,253})/g)) if (aligned(m[1]!)) return true;
    for (const m of h.matchAll(/\bdkim=pass\b[^;]{0,400}?header\.[id]=@?([a-z0-9.-]{1,253})/g)) if (aligned(m[1]!)) return true;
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
export function matchSubscription(rows: readonly Row[], r: Pick<ParsedReceipt, 'vendor' | 'vendorSlug'>, aliases: Record<string, string[]>): Match {
  const byKey = rows.filter((row) => text(row['Sync key']) === `sub:${r.vendorSlug}`);
  if (byKey.length === 1) return { row: byKey[0]!, how: 'key' };
  const names = new Set([r.vendor, r.vendorSlug, ...(aliases[r.vendorSlug] ?? [])].map(norm).filter((n) => n.length >= 2));
  const fields = (row: Row) => [row.Name, row.Vendor, row.Provider].map(text).filter(Boolean);
  const exact = rows.filter((row) => fields(row).some((f) => names.has(norm(f))));
  if (exact.length === 1) return { row: exact[0]!, how: 'name' };
  if (exact.length > 1) return { ambiguous: exact };
  const first = rows.filter((row) => fields(row).some((f) => names.has(norm(f.split(/[\s·\-–—:(/]+/)[0] ?? ''))));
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
}

export interface Plan {
  ledger: Array<{ key: string } & Record<string, Cell>>;
  subscriptions: Array<{ key: string } & Record<string, Cell>>;
  alerts: Array<{ key: string; title: string; body: string; severity: 'info' | 'warn' }>;
}

const shown = (r: ParsedReceipt) => (r.amount !== null && r.currency ? ` for ${money(r.kind === 'refund' ? -r.amount : r.amount, r.currency)}` : '');

/**
 * What a batch of parsed receipts writes: ledger rows, subscription updates (latest charge per row,
 * never older than what the row already says) and alerts. Pure, so it is tested without a network.
 */
export function planWrites(handled: readonly Handled[], roster: readonly Row[], cfg: GmailConfig): Plan {
  const plan: Plan = { ledger: [], subscriptions: [], alerts: [] };
  const latest = new Map<string, { day: string; row: { key: string } & Record<string, Cell> }>();
  const sorted = [...handled].sort((a, b) => a.receipt.date.localeCompare(b.receipt.date) || a.msgId.localeCompare(b.msgId));
  for (const { msgId, receipt: r } of sorted) {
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
    const key = text(row['Sync key']).trim();
    if (!key) {
      // Without a Sync key the row cannot be written in place: writing would create a second row.
      plan.alerts.push({
        key: `adopt:gmail:${r.vendorSlug}`,
        title: `Link ${r.vendor} to its subscription row`,
        body: `Receipts from ${r.vendor} match your "${text(row.Name).slice(0, 60) || r.vendor}" subscription. Set its Sync key to sub:${r.vendorSlug} so the gmail connector can keep Last charged, Amount and Renews on current. Owner, Decision, Hard cap and Notes are never touched.`,
        severity: 'info',
      });
      continue;
    }
    // Monotonic: an older receipt (or one replayed) never moves Last charged back.
    const have = dayOfCell(row['Last charged']);
    const prior = latest.get(key);
    if ((have && r.date < have) || (prior && r.date < prior.day)) continue;
    const update: { key: string } & Record<string, Cell> = { key, 'Last charged': r.date, Amount: round2(r.amount), Currency: r.currency };
    if (r.billingCycle) {
      update['Renews on'] = nextRenewal(r.date, r.billingCycle);
      if (!text(row.Billing)) update.Billing = CYCLE_LABEL[r.billingCycle];
    }
    latest.set(key, { day: r.date, row: update });
  }
  plan.subscriptions = [...latest.values()].map((v) => v.row);
  return plan;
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

async function historyPages(
  ctx: Ctx,
  tokens: GoogleTokenSource,
  req: TokenRequest,
  start: string,
  pageToken: string | null | undefined,
): Promise<{ ids: string[]; historyId: string; pageToken: string | null } | 'expired'> {
  const ids: string[] = [];
  let token = pageToken && PAGE_TOKEN.test(pageToken) ? pageToken : null;
  let historyId = start;
  for (let page = 0; page < ctx.config.maxPages; page++) {
    const q = new URLSearchParams({ startHistoryId: start, historyTypes: 'messageAdded', maxResults: '100' });
    if (token) q.set('pageToken', token);
    let body: Record<string, unknown>;
    try {
      body = (await gmailGet(ctx, tokens, req, `history?${q}`, 'history')) as Record<string, unknown>;
    } catch (e) {
      if (e instanceof GmailHttpError && e.status === 404) return 'expired';
      throw e;
    }
    for (const h of Array.isArray(body.history) ? (body.history as Array<Record<string, unknown>>) : []) {
      for (const added of Array.isArray(h?.messagesAdded) ? (h.messagesAdded as Array<{ message?: { id?: unknown; labelIds?: unknown } }>) : []) {
        const id = added?.message?.id;
        const labels = Array.isArray(added?.message?.labelIds) ? (added.message!.labelIds as unknown[]) : [];
        if (typeof id === 'string' && MSG_ID.test(id) && !labels.some((l) => typeof l === 'string' && SKIP_LABELS.has(l))) ids.push(id);
      }
    }
    if (typeof body.historyId === 'string' && HISTORY_ID.test(body.historyId)) historyId = body.historyId;
    token = typeof body.nextPageToken === 'string' && PAGE_TOKEN.test(body.nextPageToken) ? body.nextPageToken : null;
    if (!token) return { ids, historyId, pageToken: null };
  }
  // Page cap reached: keep the start, continue from this page next run.
  return { ids, historyId: start, pageToken: token };
}

async function searchIds(ctx: Ctx, tokens: GoogleTokenSource, req: TokenRequest, query: string): Promise<{ ids: string[]; truncated: boolean }> {
  const ids: string[] = [];
  let token: string | null = null;
  for (let page = 0; page < ctx.config.maxPages; page++) {
    const q = new URLSearchParams({ q: query, maxResults: '100' });
    if (token) q.set('pageToken', token);
    const body = (await gmailGet(ctx, tokens, req, `messages?${q}`, 'search')) as Record<string, unknown>;
    for (const m of Array.isArray(body.messages) ? (body.messages as Array<{ id?: unknown }>) : []) {
      if (typeof m?.id === 'string' && MSG_ID.test(m.id)) ids.push(m.id);
    }
    token = typeof body.nextPageToken === 'string' && PAGE_TOKEN.test(body.nextPageToken) ? body.nextPageToken : null;
    if (!token) return { ids, truncated: false };
  }
  return { ids, truncated: true };
}

async function readMessage(ctx: Ctx, tokens: GoogleTokenSource, req: TokenRequest, id: string): Promise<{ receipt: ParsedReceipt | null; reason?: string }> {
  const fetchMsg = async (format: string) => {
    try {
      return (await gmailGet(ctx, tokens, req, `messages/${id}?${format}`, 'message')) as GmailMessage;
    } catch (e) {
      if (e instanceof GmailHttpError && e.status === 404) return null; // deleted since it was listed
      throw e;
    }
  };
  const meta = await fetchMsg('format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Authentication-Results');
  if (!meta) return { receipt: null, reason: 'gone' };
  const labels = Array.isArray(meta.labelIds) ? (meta.labelIds as unknown[]) : [];
  if (labels.some((l) => typeof l === 'string' && SKIP_LABELS.has(l))) return { receipt: null, reason: 'label' };
  const sender = parseFrom(headerValues(meta, 'From')[0] ?? '');
  if (!sender || !senderAllowed(sender, ctx.config.senders)) return { receipt: null, reason: 'sender' };
  if (ctx.config.requireAuth && !authenticated(headerValues(meta, 'Authentication-Results'), sender.domain)) return { receipt: null, reason: 'unauthenticated' };
  const size = num(meta.sizeEstimate);
  if (size !== null && size > 4 * 1024 * 1024) return { receipt: null, reason: 'size' };
  const full = await fetchMsg('format=full');
  if (!full) return { receipt: null, reason: 'gone' };
  const date = receivedDay(full) ?? receivedDay(meta);
  if (!date || !isDay(date)) return { receipt: null, reason: 'date' };
  const receipt = parseReceipt({ from: headerValues(full, 'From')[0] ?? '', subject: headerValues(full, 'Subject')[0] ?? '', date, text: bodyText(messageParts(full)) });
  return { receipt, reason: receipt ? undefined : 'not-a-receipt' };
}

async function syncReceipts(ctx: Ctx, tokens: GoogleTokenSource): Promise<void> {
  const cfg = ctx.config;
  const req: TokenRequest = { connector: 'gmail', scopes: [GMAIL_SCOPE], useClientSecret: cfg.useClientSecret };
  const prior = (await ctx.cursor.get<GmailCursor>()) ?? {};
  const seen = (prior.seen ?? []).filter((h) => typeof h === 'string' && /^[0-9a-f]{24}$/.test(h));
  const seenSet = new Set(seen);

  let ids: string[] = [];
  let historyId: string | undefined;
  let pageToken: string | null = null;
  let mode: 'history' | 'search' = 'search';
  if (prior.historyId && HISTORY_ID.test(prior.historyId)) {
    const h = await historyPages(ctx, tokens, req, prior.historyId, prior.pageToken);
    if (h !== 'expired') {
      mode = 'history';
      ids = h.ids;
      historyId = h.historyId;
      pageToken = h.pageToken;
    } else {
      ctx.log('Gmail history id expired: searching instead');
    }
  }
  if (mode === 'search') {
    // The mailbox position first, so mail arriving during the search is in the next run's history.
    const profile = (await gmailGet(ctx, tokens, req, 'profile', 'profile')) as { historyId?: unknown };
    historyId = typeof profile.historyId === 'string' && HISTORY_ID.test(profile.historyId) ? profile.historyId : undefined;
    const last = prior.lastSyncedAt ? Date.parse(prior.lastSyncedAt) : NaN;
    const after = Number.isFinite(last) ? last - cfg.overlapDays * DAY_MS : ctx.now.getTime() - cfg.lookbackDays * DAY_MS;
    const found = await searchIds(ctx, tokens, req, fallbackQuery(cfg.senders, after));
    if (found.truncated) ctx.log('Gmail search hit its page cap: older receipts in the window were skipped', { pages: cfg.maxPages });
    ids = found.ids;
  }

  const todo = [...new Set(ids)].filter((id) => !seenSet.has(hashId(id, 24)));
  const batch = todo.slice(0, cfg.maxMessages);
  const handled: Handled[] = [];
  const skipped: Record<string, number> = {};
  for (const id of batch) {
    const { receipt, reason } = await readMessage(ctx, tokens, req, id);
    if (receipt) handled.push({ msgId: id, receipt });
    else skipped[reason ?? 'other'] = (skipped[reason ?? 'other'] ?? 0) + 1;
  }
  const done = new Set(batch.map((id) => hashId(id, 24)));

  let plan: Plan = { ledger: [], subscriptions: [], alerts: [] };
  if (handled.length) {
    plan = planWrites(handled, await ctx.query('subscriptions'), cfg);
    if (plan.ledger.length) await ctx.rows('expenses').upsert(plan.ledger);
    if (plan.subscriptions.length) await ctx.rows('subscriptions').upsert(plan.subscriptions);
    for (const a of plan.alerts) await ctx.alert.emit(a);
  }

  // More than one run's worth of messages: keep the history position, so the rest comes next run.
  const more = todo.length > batch.length;
  const next: GmailCursor = {
    // A capped search keeps no history id either: the next run searches the same window again.
    historyId: more ? (mode === 'history' ? prior.historyId : undefined) : historyId,
    pageToken: more && mode === 'history' ? (prior.pageToken ?? null) : pageToken,
    lastSyncedAt: more ? prior.lastSyncedAt : ctx.now.toISOString(),
    seen: [...seen.filter((h) => !done.has(h)), ...done].slice(-cfg.dedupeWindow),
  };
  if (!next.historyId) delete next.historyId;
  if (!next.lastSyncedAt) delete next.lastSyncedAt;
  ctx.cursor.set(next);
  ctx.log('Synced Gmail receipts', { mode, messages: batch.length, receipts: handled.length, ledger: plan.ledger.length, subscriptions: plan.subscriptions.length, alerts: plan.alerts.length, skipped, more });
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
