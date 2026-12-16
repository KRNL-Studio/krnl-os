import { format, formatDistanceStrict } from 'date-fns';

/*
 * Dates and times as KRNL OS writes them: day first ("1 Dec 2026"), a 24-hour clock ("14:05"), and never the
 * browser's locale, so the same moment reads the same on every machine.
 */

/** "just now" under a minute, then "3 minutes ago". A time a moment ahead of `now` reads as just now too. */
export function ago(at: number, now = Date.now()): string {
  if (now - at < 60_000) return 'just now';
  return formatDistanceStrict(at, now, { addSuffix: true });
}

/** "14:05". */
export const clock = (at: number | Date) => format(at, 'HH:mm');

/** "1 Dec 2026". */
export const day = (at: number | Date) => format(at, 'd MMM yyyy');

/** "1 Dec 2026, 14:05": a full moment, as a hint on a shorter time. */
export const stamp = (at: number | Date) => format(at, 'd MMM yyyy, HH:mm');
