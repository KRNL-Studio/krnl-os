// Calendar arithmetic on plain `YYYY-MM-DD` / `YYYY-MM` strings, so a day means the same thing
// everywhere it is compared, whatever the machine's own time zone is.

const DAY = 86_400_000;

/** The calendar day of `at` in `timeZone` (an IANA name such as `Asia/Kolkata`, or `UTC`). */
export function dayIn(at: Date, timeZone = 'UTC'): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export const monthOf = (day: string): string => day.slice(0, 7);

const toUtc = (day: string): number => {
  const [y, m, d] = day.split('-').map(Number);
  return Date.UTC(y!, m! - 1, d!);
};

const fromUtc = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export const addDays = (day: string, n: number): string => fromUtc(toUtc(day) + n * DAY);

/** Whole days from `a` to `b` (positive when `b` is later). */
export const daysBetween = (a: string, b: string): number => Math.round((toUtc(b) - toUtc(a)) / DAY);

export function daysInMonth(month: string): number {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y!, m!, 0)).getUTCDate();
}

export function previousMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 2, 1)).toISOString().slice(0, 7);
}

export const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
export const isMonth = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}$/.test(s);

/** A date cell as KRNL OS returns it (a string, epoch ms, or `{ start }`), as a day, or null. */
export function dayOfCell(v: unknown, timeZone = 'UTC'): string | null {
  if (v == null || v === '') return null;
  if (typeof v === 'object' && !Array.isArray(v) && 'start' in (v as object)) return dayOfCell((v as { start: unknown }).start, timeZone);
  if (typeof v === 'string') {
    if (isDay(v)) return v;
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : dayIn(new Date(t), timeZone);
  }
  if (typeof v === 'number' && Number.isFinite(v)) return dayIn(new Date(v), timeZone);
  return null;
}
