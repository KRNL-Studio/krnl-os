import { format, formatDistanceStrict } from 'date-fns';

/*
 * Dates and times as KRNL OS writes them: day first ("1 Dec 2026"), a 24-hour clock ("14:05"), and never the
 * browser's locale, so the same moment reads the same on every machine.
 */

/**
 * "just now" within a minute either way, then "3 minutes ago". Each step counts whole units, so 59 and a half minutes
 * is "59 minutes ago", never "60 minutes ago", and a day less a minute is "23 hours ago". A time ahead of `now` says
 * how far ahead ("in 2 days", when an invite runs out); a moment ahead (written since the clock last ticked) is just
 * now.
 */
export function ago(at: number, now = Date.now()): string {
  if (Math.abs(now - at) < 60_000) return 'just now';
  return formatDistanceStrict(at, now, { addSuffix: true, roundingMethod: 'floor' });
}

/** "14:05". */
export const clock = (at: number | Date) => format(at, 'HH:mm');

/** "1 Dec 2026". */
export const day = (at: number | Date) => format(at, 'd MMM yyyy');

/** "1 Dec 2026, 14:05": a full moment, as a hint on a shorter time. */
export const stamp = (at: number | Date) => format(at, 'd MMM yyyy, HH:mm');

const sameYear = (at: number | Date, now: number | Date) => new Date(at).getFullYear() === new Date(now).getFullYear();

/** "Mon". */
export const weekday = (at: number | Date) => format(at, 'EEE');

/** "Mon 8 Dec", and "Mon 8 Dec 2025" in another year than `now`'s. */
export const weekdayDay = (at: number | Date, now: number | Date = Date.now()) => format(at, sameYear(at, now) ? 'EEE d MMM' : 'EEE d MMM yyyy');

/** "3 Dec", and "3 Dec 2025" in another year than `now`'s. */
export const shortDay = (at: number | Date, now: number | Date = Date.now()) => format(at, sameYear(at, now) ? 'd MMM' : 'd MMM yyyy');
