// GitHub billing: the enhanced billing usage report for a user or organization, as a daily
// ledger (one row per day × product in `expenses`) and a monthly summary in `metered` with the
// month-to-date spend and an end-of-month projection. In the first 3 days of a month the previous
// month is fetched again too, because GitHub reports usage late.

import { defineConnector, type Cell, type SyncContext } from '../sdk.js';
import { money, obj, round2 } from './util.js';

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

export function parseGithubConfig(input: unknown): GithubConfig {
  const o = obj(input, 'github config');
  const owner = o.owner;
  if (typeof owner !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) throw new Error('github: owner must be a GitHub user or organization name');
  const ownerType = o.ownerType ?? 'user';
  if (ownerType !== 'user' && ownerType !== 'org') throw new Error("github: ownerType must be 'user' or 'org'");
  const currency = typeof o.currency === 'string' ? o.currency.toUpperCase() : 'INR';
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('github: currency must be a 3-letter code');
  const rate = o.usdToInrRate ?? (currency === 'USD' ? 1 : undefined);
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) throw new Error('github: usdToInrRate must be a positive number');
  return { owner, ownerType, usdToInrRate: rate, currency };
}

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

/** The months to fetch on `today` (UTC): this one, and the last one while usage may still be late. */
export function monthsToFetch(now: Date): string[] {
  const day = utcDay(now);
  const month = day.slice(0, 7);
  if (now.getUTCDate() > LATE_USAGE_DAYS) return [month];
  const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  return [prev, month];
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

/** Month-to-date spend and a straight-line end-of-month projection over the completed days. */
export function projection(month: string, now: Date, mtd: number): { completedDays: number; eom: number; complete: boolean } {
  const current = utcDay(now).slice(0, 7);
  const dim = daysInMonth(month);
  if (month < current) return { completedDays: dim, eom: mtd, complete: true };
  const completedDays = Math.max(1, now.getUTCDate() - 1);
  return { completedDays, eom: Math.max(mtd, (mtd / completedDays) * dim), complete: false };
}

export function ledgerRows(cfg: GithubConfig, groups: DayProduct[]): Array<{ key: string } & Record<string, Cell>> {
  return groups
    .filter((g) => round2(g.usd) !== 0)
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
  const mtdUsd = groups.reduce((s, g) => s + g.usd, 0);
  const mtd = round2(mtdUsd * cfg.usdToInrRate);
  const p = projection(month, now, mtd);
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
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`GitHub billing usage for ${month} answered ${res.status}: ${detail}`);
  }
  const body = (await res.json()) as { usageItems?: unknown };
  if (!Array.isArray(body.usageItems)) throw new Error('GitHub billing usage had no usageItems');
  return body.usageItems as UsageItem[];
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
        const done: Record<string, number> = {};
        for (const month of monthsToFetch(ctx.now)) {
          const groups = groupUsage(await fetchUsage(ctx, month, pat), month);
          const ledger = ledgerRows(ctx.config, groups);
          if (ledger.length) await ctx.rows('expenses').upsert(ledger);
          const summary = meteredRow(ctx.config, month, ctx.now, groups);
          await ctx.rows('metered').upsert([summary]);
          done[month] = summary['MTD spend'] as number;
          ctx.log('Synced GitHub billing', { month, days: new Set(groups.map((g) => g.day)).size, mtd: money(done[month]!, ctx.config.currency) });
        }
        ctx.cursor.set({ syncedAt: ctx.now.toISOString(), mtd: done });
      },
    },
  },
});
