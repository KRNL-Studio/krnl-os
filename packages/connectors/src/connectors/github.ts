// GitHub billing: the enhanced billing usage report for a user or organization, as a daily
// ledger (one row per day × product in `expenses`) and a monthly summary in `metered` with the
// month-to-date spend and an end-of-month projection.
//
// - In the first 3 days of a month the previous month is fetched again, because GitHub reports
//   usage late; and a previous month never synced after its late window closed (the sidecar was
//   offline) is fetched once more, then recorded as final in the cursor.
// - The cursor remembers which day × product rows carried a charge, so a correction that takes one
//   back to $0 writes 0 instead of leaving the old charge in the ledger. The rows about to be written
//   are checkpointed first (a write-ahead note, durable even if the run then fails), so a charge
//   written by a run that failed later — say on the summary — is still corrected if it disappears.

import { defineConnector, type Cell, type SyncContext } from '../sdk.js';
import { discardBody, money, obj, round2 } from './util.js';

export interface GithubConfig {
  owner: string;
  ownerType: 'user' | 'org';
  /** Rupees (or the configured currency) per US dollar. */
  usdToInrRate: number;
  currency: string;
}

export interface UsageItem {
  date: string;
  product: string;
  sku?: string;
  quantity?: number;
  unitType?: string;
  grossAmount?: number;
  discountAmount?: number;
  netAmount?: number;
  [k: string]: unknown;
}

export const LATE_USAGE_DAYS = 3;

export interface BillingCursor {
  syncedAt?: string;
  /** The last previous month synced after its late-usage window closed. */
  finalized?: string | null;
  mtd?: Record<string, number>;
  /** `day|product` rows that carried a charge, by month. */
  charged?: Record<string, string[]>;
}

/** Cursor key of the write-ahead note: `day|product` rows a run was about to write, by month. */
export const PENDING_CHARGED = 'pending-charged';

export function parseGithubConfig(input: unknown): GithubConfig {
  const o = obj(input, 'github config');
  const owner = o.owner;
  if (typeof owner !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) throw new Error('github: owner must be a GitHub user or organization name');
  const ownerType = o.ownerType ?? 'user';
  if (ownerType !== 'user' && ownerType !== 'org') throw new Error("github: ownerType must be 'user' or 'org'");
  const currency = typeof o.currency === 'string' ? o.currency.toUpperCase() : 'INR';
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('github: currency must be a 3-letter code');
  const rate = o.usdToInrRate ?? (currency === 'USD' ? 1 : undefined);
  // GitHub bills in US dollars. Without a rate the connector cannot write the ledger, so it says so
  // plainly rather than leaving a person to find out why it never loaded.
  if (rate === undefined) {
    throw new Error(
      `github: usdToInrRate is required. GitHub bills in US dollars and the ledger is kept in ${currency}: set usdToInrRate to ${currency} per US dollar (for example 84 for INR), or set currency to "USD"`,
    );
  }
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) throw new Error('github: usdToInrRate must be a positive number');
  return { owner, ownerType, usdToInrRate: rate, currency };
}

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

export const previousMonthOf = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);

/** True once the previous month's late-usage window has closed. */
export const lateWindowClosed = (now: Date) => now.getUTCDate() > LATE_USAGE_DAYS;

/**
 * The months to fetch at `now` (UTC): this one; and the previous one while its usage may still be
 * late, or if it was never synced after its late window closed (`finalized` is the last month that was).
 */
export function monthsToFetch(now: Date, finalized?: string | null): string[] {
  const month = utcDay(now).slice(0, 7);
  const prev = previousMonthOf(now);
  if (!lateWindowClosed(now) || !finalized || finalized < prev) return [prev, month];
  return [month];
}

export const daysInMonth = (month: string): number => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y!, m!, 0)).getUTCDate();
};

export interface DayProduct {
  day: string;
  product: string;
  usd: number;
}

/** Sums the report's items by day × product (net of discounts), keeping only days in `month`. */
export function groupUsage(items: UsageItem[], month: string): DayProduct[] {
  const sums = new Map<string, DayProduct>();
  for (const it of items) {
    const day = typeof it.date === 'string' ? it.date.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.slice(0, 7) !== month) continue;
    const product = typeof it.product === 'string' && it.product ? it.product.toLowerCase() : 'other';
    const amount = typeof it.netAmount === 'number' ? it.netAmount : (it.grossAmount ?? 0) - (it.discountAmount ?? 0);
    if (!Number.isFinite(amount)) continue;
    const k = `${day}\0${product}`;
    const cur = sums.get(k) ?? { day, product, usd: 0 };
    cur.usd += amount;
    sums.set(k, cur);
  }
  return [...sums.values()].sort((a, b) => (a.day + a.product).localeCompare(b.day + b.product));
}

/**
 * A straight-line end-of-month projection from the completed days' spend only (today is partial).
 * On the 1st no day is complete yet: the projection is then the spend so far, nothing extrapolated.
 * A past month is complete: its projection is its spend.
 */
export function projection(month: string, now: Date, mtd: number, completedSpend: number): { completedDays: number; eom: number; complete: boolean } {
  const current = utcDay(now).slice(0, 7);
  const dim = daysInMonth(month);
  if (month < current) return { completedDays: dim, eom: mtd, complete: true };
  const completedDays = now.getUTCDate() - 1;
  if (completedDays < 1) return { completedDays: 0, eom: mtd, complete: false };
  return { completedDays, eom: Math.max(mtd, (completedSpend / completedDays) * dim), complete: false };
}

/** `day|product` of every group that carries a charge. */
export const chargedKeys = (groups: DayProduct[]) => groups.filter((g) => round2(g.usd) !== 0).map((g) => `${g.day}|${g.product}`);

/**
 * Ledger rows for the charged groups, plus a zero row for each group that was charged in an earlier
 * sync (`previouslyCharged`) and is not any more — a correction back to $0.
 */
export function ledgerRows(cfg: GithubConfig, groups: DayProduct[], previouslyCharged: readonly string[] = []): Array<{ key: string } & Record<string, Cell>> {
  const charged = groups.filter((g) => round2(g.usd) !== 0);
  const now = new Set(chargedKeys(groups));
  const zeroed = previouslyCharged
    .filter((k) => !now.has(k))
    .map((k) => {
      const [day, product] = k.split('|') as [string, string];
      return { day, product, usd: 0 };
    });
  return [...charged, ...zeroed]
    .filter((g) => /^\d{4}-\d{2}-\d{2}$/.test(g.day) && g.product)
    .map((g) => ({
      key: `led:github:${cfg.owner.toLowerCase()}:${g.day}:${g.product}`,
      Name: `GitHub ${g.product} · ${g.day}`,
      Date: g.day,
      Provider: 'GitHub',
      Account: cfg.owner,
      Product: g.product,
      Amount: round2(g.usd * cfg.usdToInrRate),
      Currency: cfg.currency,
      'Amount (USD)': round2(g.usd),
      Source: 'github',
    }));
}

export function meteredRow(cfg: GithubConfig, month: string, now: Date, groups: DayProduct[]): { key: string } & Record<string, Cell> {
  const today = utcDay(now);
  const mtd = round2(groups.reduce((s, g) => s + g.usd, 0) * cfg.usdToInrRate);
  const completed = round2(groups.filter((g) => g.day < today).reduce((s, g) => s + g.usd, 0) * cfg.usdToInrRate);
  const p = projection(month, now, mtd, completed);
  return {
    key: `metered:github:${cfg.owner.toLowerCase()}:${month}`,
    Name: `GitHub · ${cfg.owner} · ${month}`,
    Provider: 'GitHub',
    Account: cfg.owner,
    Month: month,
    'MTD spend': mtd,
    'EOM projection': round2(p.eom),
    Currency: cfg.currency,
    'Last synced': now.toISOString(),
  };
}

export function usagePath(cfg: GithubConfig, month: string): string {
  const [y, m] = month.split('-').map(Number);
  const base = cfg.ownerType === 'org' ? `/organizations/${encodeURIComponent(cfg.owner)}` : `/users/${encodeURIComponent(cfg.owner)}`;
  return `${base}/settings/billing/usage?year=${y}&month=${m}`;
}

async function fetchUsage(ctx: SyncContext<GithubConfig>, month: string, pat: string): Promise<UsageItem[]> {
  const res = await ctx.fetch(`https://api.github.com${usagePath(ctx.config, month)}`, {
    headers: {
      authorization: `Bearer ${pat}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'krnl-connectors',
    },
  });
  if (!res.ok) {
    // The status only: an upstream error body can echo anything, credentials included.
    await discardBody(res);
    const hint = res.status === 401 || res.status === 403 ? ' (check the pat secret and its billing permission)' : res.status === 404 ? ' (check owner and ownerType)' : '';
    throw new Error(`GitHub billing usage for ${month} answered ${res.status}${hint}`);
  }
  // Parsed by hand: a JSON SyntaxError quotes the text it choked on, which is upstream's to choose.
  let body: unknown;
  try {
    body = JSON.parse(await res.text());
  } catch {
    throw new Error(`GitHub billing usage for ${month} was not valid JSON`);
  }
  const items = body && typeof body === 'object' ? (body as { usageItems?: unknown }).usageItems : undefined;
  if (!Array.isArray(items)) throw new Error('GitHub billing usage had no usageItems');
  return items as UsageItem[];
}

export const githubConnector = defineConnector<GithubConfig>({
  id: 'github',
  secrets: ['pat'],
  hosts: ['api.github.com'],
  config: parseGithubConfig,
  streams: {
    billing: {
      every: '6h',
      async sync(ctx) {
        const pat = await ctx.secret('pat');
        const prior = (await ctx.cursor.get<BillingCursor>()) ?? {};
        // Rows an earlier run was about to write but never confirmed: they may carry a charge.
        const pending = { ...((await ctx.cursor.get<Record<string, string[]>>(PENDING_CHARGED)) ?? {}) };
        const charged: Record<string, string[]> = {};
        const mtd: Record<string, number> = {};
        let finalized = prior.finalized ?? null;
        // Include any month with unconfirmed write-ahead rows so a month rollover never drops a pending $0 correction.
        const pendingMonths = Object.keys(pending).filter((m) => /^\d{4}-\d{2}$/.test(m) && (pending[m]?.length ?? 0) > 0);
        const months = [...new Set([...pendingMonths, ...monthsToFetch(ctx.now, finalized)])].sort();
        for (const month of months) {
          const groups = groupUsage(await fetchUsage(ctx, month, pat), month);
          const before = [...new Set([...(prior.charged?.[month] ?? []), ...(pending[month] ?? [])])].sort();
          const ledger = ledgerRows(ctx.config, groups, before);
          if (ledger.length) {
            // Write-ahead: note every charged row before writing, so no acked charge is ever forgotten.
            pending[month] = [...new Set([...(pending[month] ?? []), ...chargedKeys(groups)])].sort();
            await ctx.cursor.checkpoint(pending, PENDING_CHARGED);
            await ctx.rows('expenses').upsert(ledger);
          }
          const summary = meteredRow(ctx.config, month, ctx.now, groups);
          await ctx.rows('metered').upsert([summary]);
          charged[month] = chargedKeys(groups);
          mtd[month] = summary['MTD spend'] as number;
          if (month === previousMonthOf(ctx.now) && lateWindowClosed(ctx.now)) finalized = month;
          ctx.log('Synced GitHub billing', { month, days: new Set(groups.map((g) => g.day)).size, mtd: money(mtd[month]!, ctx.config.currency) });
        }
        // Keep what was charged for months that may still be corrected (this one and the last).
        const keep = new Set([utcDay(ctx.now).slice(0, 7), previousMonthOf(ctx.now)]);
        const next: BillingCursor = { syncedAt: ctx.now.toISOString(), finalized, mtd, charged: {} };
        for (const m of keep) {
          const c = charged[m] ?? prior.charged?.[m];
          if (c) next.charged![m] = c;
        }
        ctx.cursor.set(next);
        // Everything noted is now in `charged` (or was zeroed): the note is cleared with the commit.
        ctx.cursor.set({}, PENDING_CHARGED);
      },
    },
  },
});
