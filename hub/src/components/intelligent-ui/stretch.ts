/** Stretches of days: the last 30, this month, this year. And the same length of time before each. */
import { both, grainKey, mondayOf, type UiGrain } from './answers';
import type { UiFilter, UiOver } from './schema';
import { addDays, daysBetween, monthLabel } from './values';
import { calendarDay } from '@/lib/dates';

/** Two days and every day between them. */
export type Stretch = { from: string; to: string };

const first = (year: number, month: number) => new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
/** This many months later: the same day, or the last one that month has. */
export function addMonths(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const start = first(y, m - 1 + n);
  const last = addDays(first(y, m + n), -1);
  return addDays(start, Math.min(d, Number(last.slice(8))) - 1);
}

/** The days a block looks at. This week, month and year run to their end, so what is still to come is in them. */
export function stretchOf({ last = 1, unit }: UiOver, today: string): Stretch {
  if (unit === 'day') return { from: addDays(today, 1 - last), to: today };
  if (unit === 'week') return { from: addDays(mondayOf(today), 7 * (1 - last)), to: addDays(mondayOf(today), 6) };
  const year = Number(today.slice(0, 4));
  if (unit === 'year') return { from: `${year + 1 - last}-01-01`.padStart(10, '0'), to: `${today.slice(0, 4)}-12-31` };
  const start = `${today.slice(0, 7)}-01`;
  return { from: addMonths(start, 1 - last), to: addDays(addMonths(start, 1), -1) };
}

/** A day as far into the stretch before as this one is into its own. */
export function dayBefore({ last = 1, unit }: UiOver, day: string): string {
  if (unit === 'day' || unit === 'week') return addDays(day, (unit === 'week' ? -7 : -1) * last);
  return addMonths(day, (unit === 'year' ? -12 : -1) * last);
}

/** The whole stretch before. */
export function stretchBefore(over: UiOver, today: string): Stretch {
  const { from } = stretchOf(over, today);
  return { from: dayBefore(over, from), to: addDays(from, -1) };
}

/** Only as much of the stretch before as has passed of this one, so half a month is set beside half a month. */
export function soFarBefore(over: UiOver, today: string): Stretch {
  const whole = stretchBefore(over, today);
  const to = dayBefore(over, today);
  return { from: whole.from, to: to < whole.to ? to : whole.to };
}

/** "the 30 days before", "last month by now". */
export function beforeWords({ last = 1, unit }: UiOver): string {
  if (last > 1) return `the ${last} ${unit}s before`;
  return unit === 'day' ? 'yesterday' : `last ${unit} by now`;
}

export const within = (propertyId: string, { from, to }: Stretch): UiFilter => ({
  op: 'and',
  filters: [
    { propertyId, op: 'gte', value: from },
    { propertyId, op: 'lte', value: to },
  ],
});

/** A block's own filter with the days it looks at. */
export const during = (filter: UiFilter | undefined, over: UiOver | undefined, stretch: Stretch | undefined) =>
  over && stretch ? both(filter, within(over.propertyId, stretch)) : filter;

export type DateGrain = Extract<UiGrain, 'day' | 'week' | 'month' | 'year'>;
/** Every date from one day to another, as the keys rows are grouped under. */
export function keysOf({ from, to }: Stretch, grain: DateGrain): string[] {
  const keys: string[] = [];
  for (let day = from; day <= to; day = grain === 'day' ? addDays(day, 1) : grain === 'week' ? addDays(mondayOf(day), 7) : addMonths(`${day.slice(0, grain === 'month' ? 7 : 4)}${grain === 'month' ? '-01' : '-01-01'}`, grain === 'month' ? 1 : 12))
    keys.push(grainKey(day, grain)!);
  return keys;
}

/** The first day a key stands for. */
export const dayOfKey = (key: string) => (key.length === 4 ? `${key}-01-01` : key.length === 7 ? `${key}-01` : key);

/** How finely to draw a stretch, so there are neither too few points nor too many to tell apart. */
export function grainFor({ from, to }: Stretch): DateGrain {
  const days = daysBetween(from, to) + 1;
  return days <= 62 ? 'day' : days <= 230 ? 'week' : days <= 1500 ? 'month' : 'year';
}

const SHORT = { day: 'tick', week: 'tick', month: 'month', year: 'month' } as const;
/** A few dates to write under a drawing: the first of each month of a long stretch, else four spread along it. */
export function marksOf(keys: string[], grain: DateGrain): { at: number; label: string }[] {
  if (grain === 'year') return keys.map((label, at) => ({ at, label }));
  const say = (key: string) => (grain === 'month' ? monthLabel(key).slice(0, 3) : calendarDay(key, SHORT[grain]));
  if (grain === 'month') {
    const step = Math.ceil(keys.length / 12);
    return keys.flatMap((key, at) => (at % step ? [] : [{ at, label: say(key) }]));
  }
  const last = keys.length - 1;
  const at = last < 3 ? keys.map((_, i) => i) : [0, 1 / 3, 2 / 3, 1].map((k) => Math.round(k * last));
  return [...new Set(at)].map((i) => ({ at: i, label: say(keys[i]) }));
}
