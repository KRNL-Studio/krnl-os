// Burn alerts: reads what the other connectors (and people) put in the burn-tracker databases and
// raises alerts in #burn-alerts. It has no hosts and no secrets. Every alert has a stable key, so
// running it again — after a crash, or several times in a day — never posts the same alert twice.
//
//   renewal:<rowId>:<renewsOn>              a fixed subscription renews within 3 days (or renewed
//                                           while the machine was asleep and nobody was told)
//   spike:<provider>:<account>:<day>        a completed day's spend above max(2 × trailing 7-day
//                                           mean, spikeFloor); the last 3 completed days are always
//                                           rechecked, so a day whose usage lands late still alerts
//   cap:<provider>:<account>:<YYYY-MM>:<80|100>
//                                           a metered row's MTD or projected spend at 80% / 100% of
//                                           its own Hard cap (one account's headroom never hides
//                                           another's breach)
//   cap:total:<YYYY-MM>:<80|100>            all spend in the month against the total monthly cap
//
// Every amount is converted to the base currency (`currency`, INR by default) before it is summed
// or compared, using `usdToInrRate` and `rates`; rows in a currency with no rate are left out.

import { defineConnector, type Alert, type Row } from '../sdk.js';
import { addDays, dayIn, dayOfCell, daysBetween, monthOf } from '../runtime/dates.js';
import { money, num, obj, slug, text } from './util.js';

export interface BurnAlertsConfig {
  timeZone: string;
  currency: string;
  /** A day's spend is a spike only above this, however quiet the week before was. */
  spikeFloor: number;
  /** All spend in a month — metered plus fixed subscriptions — above which to warn. */
  totalCap: number;
  renewalDays: number;
  /** How far back a run after a long sleep looks for renewals and spikes nobody was told about. */
  catchUpDays: number;
  /** Completed days always rechecked for spikes, for usage that is reported late. */
  recheckDays: number;
  /** Units of the base currency per unit of another currency, e.g. `{ USD: 85 }`. */
  rates: Record<string, number>;
}

/** `amount` in `currency`, as the base currency; null when there is no rate for it. */
export function toBase(amount: number, currency: unknown, cfg: Pick<BurnAlertsConfig, 'currency' | 'rates'>): number | null {
  const c = text(currency).trim().toUpperCase();
  if (!c || c === cfg.currency) return amount;
  const rate = cfg.rates[c];
  return rate ? amount * rate : null;
}

export function parseBurnAlertsConfig(input: unknown): BurnAlertsConfig {
  const o = obj(input, 'burn-alerts config');
  const positive = (v: unknown, d: number, what: string) => {
    if (v === undefined) return d;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`burn-alerts: ${what} must be a non-negative number`);
    return v;
  };
  const timeZone = typeof o.timeZone === 'string' ? o.timeZone : 'Asia/Kolkata';
  try {
    dayIn(new Date(0), timeZone);
  } catch {
    throw new Error('burn-alerts: timeZone is not a known time zone');
  }
  const currency = typeof o.currency === 'string' ? o.currency.toUpperCase() : 'INR';
  const rates: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj(o.rates, 'burn-alerts rates'))) {
    if (typeof v !== 'number' || !(v > 0)) throw new Error(`burn-alerts: rates.${k} must be a positive number`);
    rates[k.toUpperCase()] = v;
  }
  if (o.usdToInrRate !== undefined) {
    if (typeof o.usdToInrRate !== 'number' || !(o.usdToInrRate > 0)) throw new Error('burn-alerts: usdToInrRate must be a positive number');
    if (currency === 'INR') rates.USD = o.usdToInrRate;
  }
  return {
    timeZone,
    currency,
    spikeFloor: positive(o.spikeFloor, 1000, 'spikeFloor'),
    totalCap: positive(o.totalCap, 300_000, 'totalCap'),
    renewalDays: positive(o.renewalDays, 3, 'renewalDays'),
    catchUpDays: positive(o.catchUpDays, 7, 'catchUpDays'),
    recheckDays: positive(o.recheckDays, 3, 'recheckDays'),
    rates,
  };
}

const cancelled = (r: Row) => /cancel/i.test(text(r.Status)) || /cancel/i.test(text(r.Decision));

/** Renewals to warn about on `today`: due within `renewalDays`, or missed since the last run. */
export function renewalAlerts(rows: Row[], today: string, lastRunDay: string | null, cfg: BurnAlertsConfig): Alert[] {
  const from = lastRunDay ? (daysBetween(lastRunDay, today) > cfg.catchUpDays ? addDays(today, -cfg.catchUpDays) : lastRunDay) : today;
  const out: Alert[] = [];
  for (const r of rows) {
    if (cancelled(r)) continue;
    const on = dayOfCell(r['Renews on'] ?? r['Renewal date'] ?? r.Renews, cfg.timeZone);
    if (!on) continue;
    const inDays = daysBetween(today, on);
    if (inDays > cfg.renewalDays || daysBetween(from, on) < 0) continue;
    const name = text(r.Name) || 'A subscription';
    const amount = num(r.Amount);
    const cost = amount !== null ? ` for ${money(amount, text(r.Currency) || cfg.currency)}` : '';
    const when = inDays > 1 ? `in ${inDays} days` : inDays === 1 ? 'tomorrow' : inDays === 0 ? 'today' : `${-inDays} day${inDays === -1 ? '' : 's'} ago`;
    out.push({
      key: `renewal:${r.id}:${on}`,
      title: inDays >= 0 ? `${name} renews ${when}` : `${name} renewed ${when}`,
      body: `${name} renews on ${on}${cost}. Cancel it before then if it is no longer needed, or set its Decision.`,
      severity: inDays <= 1 ? 'warn' : 'info',
    });
  }
  return out;
}

/** Days whose spend spiked, among the completed days from `fromDay` to yesterday. */
export function spikeAlerts(rows: Row[], today: string, fromDay: string, cfg: BurnAlertsConfig): Alert[] {
  const byAccount = new Map<string, { provider: string; account: string; days: Map<string, number> }>();
  for (const r of rows) {
    const day = dayOfCell(r.Date, cfg.timeZone);
    const raw = num(r.Amount);
    const amount = raw === null ? null : toBase(raw, r.Currency, cfg);
    if (!day || amount === null) continue;
    const provider = text(r.Provider) || 'unknown';
    const account = text(r.Account) || 'default';
    const k = `${slug(provider)}\0${slug(account)}`;
    const acc = byAccount.get(k) ?? { provider, account, days: new Map() };
    acc.days.set(day, (acc.days.get(day) ?? 0) + amount);
    byAccount.set(k, acc);
  }
  const yesterday = addDays(today, -1);
  const out: Alert[] = [];
  for (const { provider, account, days } of byAccount.values()) {
    for (let day = fromDay; daysBetween(day, yesterday) >= 0; day = addDays(day, 1)) {
      const spend = days.get(day) ?? 0;
      let week = 0;
      for (let i = 1; i <= 7; i++) week += days.get(addDays(day, -i)) ?? 0;
      const mean = week / 7;
      const threshold = Math.max(2 * mean, cfg.spikeFloor);
      if (spend <= threshold) continue;
      out.push({
        key: `spike:${slug(provider)}:${slug(account)}:${day}`,
        title: `${provider} spend spiked on ${day}`,
        body: `${provider} (${account}) spent ${money(spend, cfg.currency)} on ${day}, against a 7-day average of ${money(mean, cfg.currency)}.`,
        severity: spend > 4 * Math.max(mean, cfg.spikeFloor / 2) ? 'critical' : 'warn',
      });
    }
  }
  return out;
}

function monthlyCost(r: Row, cfg: BurnAlertsConfig): number {
  const raw = num(r.Amount);
  const amount = raw === null ? null : toBase(raw, r.Currency, cfg);
  if (amount === null) return 0;
  const cycle = text(r.Billing ?? r.Cycle ?? r.Interval).toLowerCase();
  if (/year|annual/.test(cycle)) return amount / 12;
  if (/quarter/.test(cycle)) return amount / 3;
  if (/week/.test(cycle)) return (amount * 52) / 12;
  return amount;
}

function capAlert(scope: string, label: string, month: string, mtd: number, eom: number, cap: number, currency: string): Alert | null {
  if (!(cap > 0)) return null;
  const worst = Math.max(mtd, eom);
  const level = worst >= cap ? 100 : worst >= 0.8 * cap ? 80 : 0;
  if (!level) return null;
  const actual = mtd >= (level / 100) * cap;
  return {
    key: `cap:${scope}:${month}:${level}`,
    title: `${label} ${actual ? 'is at' : 'is projected to reach'} ${level === 100 ? 'its cap' : '80% of its cap'} for ${month}`,
    body: `${label}: ${money(mtd, currency)} so far this month, ${money(eom, currency)} projected, against a cap of ${money(cap, currency)} (${Math.round((worst / cap) * 100)}%).`,
    severity: level === 100 ? 'critical' : 'warn',
  };
}

/** Each metered row against its own Hard cap, and the total monthly cap. */
export function capAlerts(metered: Row[], subscriptions: Row[], month: string, cfg: BurnAlertsConfig): Alert[] {
  const out: Alert[] = [];
  // Track spend per (provider, base account) so scoped sub-budgets (e.g. `team/project`,
  // `team/product`) are checked against their own Hard cap without double-counting into totalCap.
  const totals = new Map<string, { base?: { mtd: number; eom: number }; scopedMtd: number; scopedEom: number }>();
  for (const r of metered.filter((r) => text(r.Month) === month)) {
    const conv = (v: unknown) => {
      const n = num(v);
      return n === null ? null : toBase(n, r.Currency, cfg);
    };
    const mtd = conv(r['MTD spend']);
    if (mtd === null) continue; // no spend, or no rate for its currency
    const eom = Math.max(mtd, conv(r['EOM projection']) ?? mtd);
    const provider = text(r.Provider) || 'unknown';
    const account = text(r.Account) || 'default';
    const slash = account.indexOf('/');
    const baseAccount = slash === -1 ? account : account.slice(0, slash);
    const groupKey = `${slug(provider)}\0${slug(baseAccount)}`;
    const group = totals.get(groupKey) ?? { scopedMtd: 0, scopedEom: 0 };
    if (slash === -1) {
      group.base = { mtd: (group.base?.mtd ?? 0) + mtd, eom: (group.base?.eom ?? 0) + eom };
    } else {
      // Sub-budgets of the same account can overlap (project vs product); take the floor (max), never sum.
      group.scopedMtd = Math.max(group.scopedMtd, mtd);
      group.scopedEom = Math.max(group.scopedEom, eom);
    }
    totals.set(groupKey, group);
    const cap = conv(r['Hard cap']);
    if (cap === null || cap <= 0) continue;
    const a = capAlert(`${slug(provider)}:${slug(account)}`, `${provider} (${account})`, month, mtd, eom, cap, cfg.currency);
    if (a) out.push(a);
  }
  let totalMtd = 0;
  let totalEom = 0;
  for (const g of totals.values()) {
    totalMtd += g.base ? g.base.mtd : g.scopedMtd;
    totalEom += g.base ? g.base.eom : g.scopedEom;
  }
  const fixed = subscriptions.filter((r) => !cancelled(r)).reduce((s, r) => s + monthlyCost(r, cfg), 0);
  const total = capAlert('total', 'Total monthly spend', month, totalMtd + fixed, totalEom + fixed, cfg.totalCap, cfg.currency);
  if (total) out.push(total);
  return out;
}

export const burnAlertsConnector = defineConnector<BurnAlertsConfig>({
  id: 'burn-alerts',
  secrets: [],
  hosts: [],
  config: parseBurnAlertsConfig,
  streams: {
    daily: {
      every: '24h',
      onWake: true,
      async sync(ctx) {
        const cfg = ctx.config;
        const today = dayIn(ctx.now, cfg.timeZone);
        const lastRunDay = ctx.lastSuccessAt ? dayIn(ctx.lastSuccessAt, cfg.timeZone) : null;
        // Completed days not yet checked: since the last run's day (which then still was today).
        const yesterday = addDays(today, -1);
        let fromDay = lastRunDay && daysBetween(lastRunDay, yesterday) >= 0 ? lastRunDay : yesterday;
        if (daysBetween(fromDay, yesterday) > cfg.catchUpDays) fromDay = addDays(yesterday, -cfg.catchUpDays);
        // A run before the day's usage landed must not miss its spike: recheck the last few days too.
        const recheckFrom = addDays(today, -Math.max(1, cfg.recheckDays));
        if (daysBetween(recheckFrom, fromDay) > 0) fromDay = recheckFrom;

        const [subscriptions, expenses, metered] = await Promise.all([ctx.query('subscriptions'), ctx.query('expenses'), ctx.query('metered')]);
        const alerts = [
          ...renewalAlerts(subscriptions, today, lastRunDay, cfg),
          ...spikeAlerts(expenses, today, fromDay, cfg),
          ...capAlerts(metered, subscriptions, monthOf(today), cfg),
        ];
        let created = 0;
        for (const a of alerts) if ((await ctx.alert.emit(a)).created) created++;
        ctx.cursor.set({ checkedThrough: today });
        ctx.log('Checked burn', { alerts: alerts.length, created });
      },
    },
  },
});
