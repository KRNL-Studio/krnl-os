// Stripe fees: what Stripe charged you, from your balance transactions, as a daily ledger in
// `expenses` (`led:stripe:<account>:<day>:fees`) and a monthly row in `metered`
// (`metered:stripe:<account>:<YYYY-MM>`) with the month-to-date spend and a straight-line
// end-of-month projection from the completed days.
//
// - Every transaction of the month is read (`GET /v1/balance_transactions`, `created[gte]`/`[lt]`,
//   paginated with `starting_after`). A month larger than `maxPages` pages fails the run rather than
//   writing a partial sum.
// - A transaction's fee is its `fee`, in the minor units of its currency (zero-decimal currencies
//   such as JPY, KRW and VND; three-decimal ones such as KWD and BHD), plus Stripe's own charges
//   billed as `stripe_fee` / `stripe_fx_fee` / `tax_fee` transactions (a negative amount, no fee).
//   Sums are kept in integer minor units per currency, then converted into the base currency.
// - The late-usage window, rollover and $0 corrections are GitHub's: the previous month is fetched
//   again during the first 3 days (or until it was synced once after them), the days that carried a
//   fee are remembered, and the rows about to be written are checkpointed first, so a fee refunded
//   away is written as 0 even if the run that wrote it failed later.
// - An optional webhook (`/hooks/<endpoint>`) checks `Stripe-Signature` (`t=…,v1=…`, HMAC-SHA256 of
//   `t.body`) in constant time within a replay window (300s by default, against when the sidecar
//   received it). A valid delivery only nudges the `fees` stream to poll; its amounts are never used.
//   Only the event's id, type and time are spooled — never the customer data a Stripe event carries.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { defineConnector, type Cell, type Connector, type RawRequest, type SyncContext, type WebhookHandler } from '../sdk.js';
import { lateWindowClosed, monthsToFetch, previousMonthOf, projection } from './github.js';
import { discardBody, money, obj, round2, slug } from './util.js';

export const STRIPE_API = 'https://api.stripe.com/v1';

export interface StripeConfig {
  /** A label for this Stripe account in row keys and names. */
  account: string;
  /** The base currency rows are written in. */
  currency: string;
  /** Units of the base currency per unit of each other currency, e.g. `{ USD: 85, EUR: 92 }`. */
  rates: Record<string, number>;
  /** Pages of 100 transactions read per month, at most. */
  maxPages: number;
  webhook?: { endpoint: string; toleranceSec: number };
}

/** Currencies Stripe counts in whole units. */
export const ZERO_DECIMAL = Object.freeze(new Set(['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']));
/** Currencies Stripe counts in thousandths. */
export const THREE_DECIMAL = Object.freeze(new Set(['bhd', 'jod', 'kwd', 'omr', 'tnd']));
/** Stripe's own charges that show as a balance transaction with a negative amount and no fee. */
export const FEE_TYPES = Object.freeze(new Set(['stripe_fee', 'stripe_fx_fee', 'tax_fee']));

export const decimalsOf = (currency: string): number => {
  const c = currency.toLowerCase();
  return ZERO_DECIMAL.has(c) ? 0 : THREE_DECIMAL.has(c) ? 3 : 2;
};

/** An integer amount in `currency`'s minor units, as major units. */
export const toMajor = (minor: number, currency: string): number => minor / 10 ** decimalsOf(currency);

const ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const ENDPOINT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const TXN_ID = /^txn_[A-Za-z0-9]{1,200}$/;
const EVT_ID = /^evt_[A-Za-z0-9]{1,200}$/;
const EVT_TYPE = /^[a-z0-9_.]{1,100}$/;

export function parseStripeConfig(input: unknown): StripeConfig {
  const o = obj(input, 'stripe config');
  const account = o.account ?? 'default';
  if (typeof account !== 'string' || !ACCOUNT.test(account)) throw new Error('stripe: account must be a short name (letters, digits, . _ -)');
  const currency = typeof o.currency === 'string' ? o.currency.toUpperCase() : 'INR';
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('stripe: currency must be a 3-letter code');
  const rates: Record<string, number> = { [currency]: 1 };
  for (const [k, v] of Object.entries(obj(o.rates, 'stripe rates'))) {
    if (!/^[A-Za-z]{3}$/.test(k) || typeof v !== 'number' || !Number.isFinite(v) || !(v > 0)) throw new Error(`stripe: rates.${k.slice(0, 8)} must be a positive number`);
    rates[k.toUpperCase()] = v;
  }
  if (o.usdToInrRate !== undefined) {
    if (typeof o.usdToInrRate !== 'number' || !Number.isFinite(o.usdToInrRate) || !(o.usdToInrRate > 0)) throw new Error('stripe: usdToInrRate must be a positive number');
    if (currency === 'INR') rates.USD = o.usdToInrRate;
  }
  rates[currency] = 1;
  const maxPages = o.maxPages ?? 50;
  if (typeof maxPages !== 'number' || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 500) throw new Error('stripe: maxPages must be a whole number from 1 to 500');
  let webhook: StripeConfig['webhook'];
  if (o.webhook !== undefined && o.webhook !== false) {
    const w = o.webhook === true ? {} : obj(o.webhook, 'stripe webhook');
    const endpoint = w.endpoint ?? 'stripe';
    if (typeof endpoint !== 'string' || !ENDPOINT.test(endpoint)) throw new Error('stripe: webhook.endpoint must be a short name');
    const toleranceSec = w.toleranceSec ?? 300;
    if (typeof toleranceSec !== 'number' || !Number.isInteger(toleranceSec) || toleranceSec < 1 || toleranceSec > 3600) throw new Error('stripe: webhook.toleranceSec must be 1 to 3600');
    webhook = { endpoint, toleranceSec };
  }
  return { account, currency, rates, maxPages, ...(webhook ? { webhook } : {}) };
}

export interface BalanceTransaction {
  id?: unknown;
  amount?: unknown;
  fee?: unknown;
  currency?: unknown;
  created?: unknown;
  type?: unknown;
  [k: string]: unknown;
}

const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);

/** A transaction's fee in minor units: its `fee`, or Stripe's own charge for a fee-type transaction. */
export function feeMinor(tx: BalanceTransaction): number {
  const fee = int(tx.fee) ?? 0;
  const amount = int(tx.amount) ?? 0;
  if (typeof tx.type === 'string' && FEE_TYPES.has(tx.type) && fee === 0) return -amount;
  return fee;
}

export interface DayFees {
  day: string;
  /** Minor units by lower-case currency. */
  minor: Record<string, number>;
}

/** Fees summed per UTC day and currency, keeping only days in `month`. */
export function groupFees(txs: readonly BalanceTransaction[], month: string): DayFees[] {
  const days = new Map<string, DayFees>();
  for (const tx of txs) {
    const created = int(tx.created);
    const currency = typeof tx.currency === 'string' && /^[a-z]{3}$/i.test(tx.currency) ? tx.currency.toLowerCase() : null;
    if (created === null || created <= 0 || !currency) continue;
    const day = new Date(created * 1000).toISOString().slice(0, 10);
    if (day.slice(0, 7) !== month) continue;
    const minor = feeMinor(tx);
    if (minor === 0) continue;
    const d = days.get(day) ?? { day, minor: {} };
    d.minor[currency] = (d.minor[currency] ?? 0) + minor;
    days.set(day, d);
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/** A day's fees in the base currency. Throws for a currency with no rate: a partial sum would be wrong. */
export function dayTotal(d: DayFees, cfg: Pick<StripeConfig, 'rates'>): number {
  let total = 0;
  for (const [c, minor] of Object.entries(d.minor)) {
    const rate = cfg.rates[c.toUpperCase()];
    if (!rate) throw new Error(`stripe: fees were charged in ${c.toUpperCase()}, which has no rate: add rates.${c.toUpperCase()} to the stripe config`);
    total += toMajor(minor, c) * rate;
  }
  return total;
}

export interface FeeGroup {
  day: string;
  amount: number;
}

export const chargedDays = (groups: readonly FeeGroup[]) => groups.filter((g) => round2(g.amount) !== 0).map((g) => g.day);

/** Ledger rows for the days that carry a fee, plus a 0 row for each day charged before and not any more. */
export function feeLedgerRows(cfg: StripeConfig, groups: readonly FeeGroup[], previouslyCharged: readonly string[] = []): Array<{ key: string } & Record<string, Cell>> {
  const now = new Set(chargedDays(groups));
  const rows = [...groups.filter((g) => now.has(g.day)), ...previouslyCharged.filter((d) => !now.has(d)).map((day) => ({ day, amount: 0 }))];
  const account = slug(cfg.account);
  return rows
    .filter((g) => /^\d{4}-\d{2}-\d{2}$/.test(g.day))
    .sort((a, b) => a.day.localeCompare(b.day))
    .map((g) => ({
      key: `led:stripe:${account}:${g.day}:fees`,
      Name: `Stripe fees · ${g.day}`,
      Date: g.day,
      Provider: 'Stripe',
      Account: cfg.account,
      Product: 'fees',
      Amount: round2(g.amount),
      Currency: cfg.currency,
      Source: 'stripe',
    }));
}

export function feeMeteredRow(cfg: StripeConfig, month: string, now: Date, groups: readonly FeeGroup[]): { key: string } & Record<string, Cell> {
  const today = now.toISOString().slice(0, 10);
  const mtd = round2(groups.reduce((s, g) => s + g.amount, 0));
  const completed = round2(groups.filter((g) => g.day < today).reduce((s, g) => s + g.amount, 0));
  const p = projection(month, now, mtd, completed);
  return {
    key: `metered:stripe:${slug(cfg.account)}:${month}`,
    Name: `Stripe fees · ${cfg.account} · ${month}`,
    Provider: 'Stripe',
    Account: cfg.account,
    Month: month,
    'MTD spend': mtd,
    'EOM projection': round2(p.eom),
    Currency: cfg.currency,
    'Last synced': now.toISOString(),
  };
}

/** The `[gte, lt)` epoch-second bounds of a UTC month. */
export function monthBounds(month: string): [number, number] {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return [Date.UTC(y, m - 1, 1) / 1000, Date.UTC(y, m, 1) / 1000];
}

type Ctx = SyncContext<StripeConfig>;

export async function fetchMonth(ctx: Ctx, month: string, apiKey: string): Promise<BalanceTransaction[]> {
  const [gte, lt] = monthBounds(month);
  const out: BalanceTransaction[] = [];
  let after: string | null = null;
  for (let page = 0; page < ctx.config.maxPages; page++) {
    const q = new URLSearchParams({ 'created[gte]': String(gte), 'created[lt]': String(lt), limit: '100' });
    if (after) q.set('starting_after', after);
    const res = await ctx.fetch(`${STRIPE_API}/balance_transactions?${q}`, { headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' } });
    if (!res.ok) {
      // The status only: an upstream error body can echo anything, credentials included.
      await discardBody(res);
      const hint = res.status === 401 ? ' (check the api_key secret)' : res.status === 403 ? ' (a restricted key needs read access to balance transactions)' : '';
      throw new Error(`Stripe balance transactions for ${month} answered ${res.status}${hint}`);
    }
    let body: unknown;
    try {
      body = JSON.parse(await res.text());
    } catch {
      throw new Error(`Stripe balance transactions for ${month} were not valid JSON`);
    }
    const list = body && typeof body === 'object' ? (body as { data?: unknown; has_more?: unknown }) : {};
    if (!Array.isArray(list.data) || typeof list.has_more !== 'boolean') throw new Error('Stripe balance transactions had no list');
    out.push(...(list.data as BalanceTransaction[]));
    if (!list.has_more) return out;
    const last = (list.data[list.data.length - 1] as BalanceTransaction | undefined)?.id;
    if (typeof last !== 'string' || !TXN_ID.test(last)) throw new Error('Stripe balance transactions paged without a usable id');
    after = last;
  }
  throw new Error(`Stripe balance transactions for ${month} run past ${ctx.config.maxPages} pages: raise maxPages in the stripe config`);
}

export interface FeesCursor {
  syncedAt?: string;
  finalized?: string | null;
  mtd?: Record<string, number>;
  /** Days that carried a fee, by month. */
  charged?: Record<string, string[]>;
}

/** Cursor key of the write-ahead note: days a run was about to write, by month. */
export const PENDING_CHARGED = 'pending-charged';

async function syncFees(ctx: Ctx): Promise<void> {
  const apiKey = await ctx.secret('api_key');
  const prior = (await ctx.cursor.get<FeesCursor>()) ?? {};
  const pending = { ...((await ctx.cursor.get<Record<string, string[]>>(PENDING_CHARGED)) ?? {}) };
  const charged: Record<string, string[]> = {};
  const mtd: Record<string, number> = {};
  let finalized = prior.finalized ?? null;
  // Any month with unconfirmed write-ahead days is fetched again, so a rollover never drops a $0 correction.
  const pendingMonths = Object.keys(pending).filter((m) => /^\d{4}-\d{2}$/.test(m) && (pending[m]?.length ?? 0) > 0);
  const months = [...new Set([...pendingMonths, ...monthsToFetch(ctx.now, finalized)])].sort();
  for (const month of months) {
    const days = groupFees(await fetchMonth(ctx, month, apiKey), month);
    const groups: FeeGroup[] = days.map((d) => ({ day: d.day, amount: dayTotal(d, ctx.config) }));
    const before = [...new Set([...(prior.charged?.[month] ?? []), ...(pending[month] ?? [])])].sort();
    const ledger = feeLedgerRows(ctx.config, groups, before);
    if (ledger.length) {
      // Write-ahead: note every charged day before writing, so no acknowledged fee is ever forgotten.
      pending[month] = [...new Set([...(pending[month] ?? []), ...chargedDays(groups)])].sort();
      await ctx.cursor.checkpoint(pending, PENDING_CHARGED);
      await ctx.rows('expenses').upsert(ledger);
    }
    const summary = feeMeteredRow(ctx.config, month, ctx.now, groups);
    await ctx.rows('metered').upsert([summary]);
    charged[month] = chargedDays(groups);
    mtd[month] = summary['MTD spend'] as number;
    if (month === previousMonthOf(ctx.now) && lateWindowClosed(ctx.now)) finalized = month;
    ctx.log('Synced Stripe fees', { month, days: charged[month]!.length, mtd: money(mtd[month]!, ctx.config.currency) });
  }
  const keep = new Set([ctx.now.toISOString().slice(0, 7), previousMonthOf(ctx.now)]);
  const next: FeesCursor = { syncedAt: ctx.now.toISOString(), finalized, mtd, charged: {} };
  for (const m of keep) {
    const c = charged[m] ?? prior.charged?.[m];
    if (c) next.charged![m] = c;
  }
  ctx.cursor.set(next);
  ctx.cursor.set({}, PENDING_CHARGED);
}

// ---- webhook ----

/** The `t` and `v1` values of a `Stripe-Signature` header, or null if it is malformed. */
export function parseStripeSignature(header: string | undefined): { t: number; v1: Buffer[] } | null {
  if (!header || header.length > 4096) return null;
  let t: number | null = null;
  const v1: Buffer[] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === 't') {
      if (!/^\d{1,12}$/.test(v) || t !== null) return null;
      t = Number(v);
    } else if (k === 'v1' && /^[0-9a-f]{64}$/i.test(v) && v1.length < 8) {
      v1.push(Buffer.from(v, 'hex'));
    }
  }
  return t !== null && v1.length ? { t, v1 } : null;
}

/** True for a `Stripe-Signature` over `rawBody` by `secret`, signed within `toleranceSec` of `receivedAt`. */
export function verifyStripeSignature(rawBody: Buffer, header: string | undefined, secret: string, receivedAt: Date, toleranceSec = 300): boolean {
  const sig = parseStripeSignature(header);
  if (!sig) return false;
  const expected = createHmac('sha256', secret).update(`${sig.t}.`, 'utf8').update(rawBody).digest();
  let ok = false;
  // Every candidate is compared (no early exit), each in constant time.
  for (const v of sig.v1) ok = (v.length === expected.length && timingSafeEqual(v, expected)) || ok;
  if (!ok) return false;
  return Math.abs(receivedAt.getTime() / 1000 - sig.t) <= toleranceSec;
}

function parsedEvent(req: RawRequest): Record<string, unknown> | null {
  try {
    const v = JSON.parse(req.rawBody.toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function stripeWebhookHandler(cfg: StripeConfig): WebhookHandler<StripeConfig> {
  const tolerance = cfg.webhook?.toleranceSec ?? 300;
  return {
    async verify(req, secret) {
      return verifyStripeSignature(req.rawBody, req.headers['stripe-signature'], await secret('webhook_secret'), req.receivedAt, tolerance);
    },
    eventId(req) {
      const id = parsedEvent(req)?.id;
      if (typeof id === 'string' && EVT_ID.test(id)) return `id:${id}`;
      return `body:${createHash('sha256').update(req.rawBody).digest('hex')}`;
    },
    // Stripe events carry customer data (emails, addresses): only these three fields are spooled.
    payload(req) {
      const e = parsedEvent(req);
      if (!e) throw new Error('Not a Stripe event');
      return {
        id: typeof e.id === 'string' && EVT_ID.test(e.id) ? e.id : null,
        type: typeof e.type === 'string' && EVT_TYPE.test(e.type) ? e.type : null,
        created: int(e.created),
      };
    },
    nudge: 'fees',
    async handle(event, ctx) {
      // Never an amount from the webhook: the nudged poll reads the balance transactions themselves.
      const e = obj(event, 'Stripe event');
      ctx.log('Stripe webhook: polling fees', { type: typeof e.type === 'string' ? e.type : null });
      ctx.cursor.set(ctx.now.toISOString(), 'last-nudge');
    },
  };
}

/** The stripe connector for a configuration: the webhook (and its secret) only when one is configured. */
export function createStripeConnector(input: unknown): Connector<StripeConfig> {
  const cfg = parseStripeConfig(input);
  return defineConnector<StripeConfig>({
    id: 'stripe',
    secrets: cfg.webhook ? ['api_key', 'webhook_secret'] : ['api_key'],
    hosts: ['api.stripe.com'],
    config: parseStripeConfig,
    streams: { fees: { every: '6h', onWake: true, sync: syncFees } },
    ...(cfg.webhook ? { webhooks: { [cfg.webhook.endpoint]: stripeWebhookHandler(cfg) } } : {}),
  });
}
