import { differenceInCalendarDays, format, formatDistanceStrict, isSameDay, parseISO, startOfWeek } from 'date-fns';

/*
 * Dates and times as KRNL OS writes them: day first ("1 Dec 2026"), a 24-hour clock ("14:05"), and never the
 * browser's locale, so the same moment reads the same on every machine.
 */

// Deadlines shared with server messages always name the same UTC day.
export { deletionDay } from '../../shared/deletion';
export { keyDay } from '../../shared/workspaceKeys';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** A whole duration for a countdown, without a direction. */
export function timeLeft(at: number, now = Date.now()): string {
  const ms = at - now;
  if (ms < MINUTE) return 'less than a minute';
  // At the autumn clock change date-fns can round 24 elapsed hours down to zero calendar days.
  if (ms >= DAY && ms < 30 * DAY) return duration(Math.floor(ms / DAY), 'day');
  return formatDistanceStrict(at, now, { roundingMethod: 'floor' });
}

/**
 * "just now" within a minute either way, then "3 minutes ago". Each step counts whole units, so 59 and a half minutes
 * is "59 minutes ago", never "60 minutes ago", and a day less a minute is "23 hours ago". A time ahead of `now` says
 * how far ahead ("in 2 days", when an invite runs out); a moment ahead (written since the clock last ticked) is just
 * now.
 */
export function ago(at: number, now = Date.now()): string {
  if (Math.abs(now - at) < MINUTE) return 'just now';
  return at > now ? `in ${timeLeft(at, now)}` : `${timeLeft(now, at)} ago`;
}

/** An event has already happened, even when the server's clock runs ahead. */
export const past = (at: number, now = Date.now()) => ago(at, Math.max(at, now));

/** A list's trailing time. After a week show the date. */
export function shortAgo(at: number, now = Date.now()): string {
  const minutes = Math.floor((now - at) / MINUTE);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return days < 7 ? `${days}d` : shortDay(at, now);
}

/** A running agent's elapsed time on the minute clock. */
export function elapsed(ms: number): string {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`;
  return `${Math.floor(hours / 24)}d`;
}

/** A wait counted as it goes by: "12 s", "1 min 5 s", then "2 h 5 min". */
export function counted(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min ${seconds % 60} s` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** A measured duration or a fixed choice, in the given units. */
export function duration(value: number, unit: 'ms' | 's' | 'second' | 'day' | 'year'): string {
  const n = Math.max(0, Math.round(value));
  if (unit === 'ms' || unit === 's') return `${n} ${unit}`;
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

const zones = new Map<string, Intl.DateTimeFormat>();
/** The day, hour and minute an instant falls on in a time zone, as numbers of a fixed width. For working out, not to show. */
export function partsIn(at: number, timeZone: string): Record<string, string> {
  let zone = zones.get(timeZone);
  if (!zone) {
    zone = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    zones.set(timeZone, zone);
  }
  return Object.fromEntries(zone.formatToParts(at).map((p) => [p.type, p.value]));
}

/** "14:05", with seconds for a retry time. */
export const clock = (at: number | Date, precision: 'minute' | 'second' = 'minute') =>
  format(at, precision === 'second' ? 'HH:mm:ss' : 'HH:mm');

/** "1 Dec 2026", or just the day number in a calendar grid. */
export const day = (at: number | Date, style: 'full' | 'number' = 'full') =>
  format(at, style === 'number' ? 'd' : 'd MMM yyyy');

/** "1 Dec 2026, 14:05". A date field supplies its typed wall time, even across a clock change. */
export const stamp = (at: number | Date, time = clock(at)) => `${day(at)}, ${time}`;

const sameYear = (at: number | Date, now: number | Date) => new Date(at).getFullYear() === new Date(now).getFullYear();

/** "Mon". */
export const weekday = (at: number | Date) => format(at, 'EEE');

/** "Mon 8 Dec", and "Mon 8 Dec 2025" in another year than `now`'s. */
export const weekdayDay = (at: number | Date, now: number | Date = Date.now()) => format(at, sameYear(at, now) ? 'EEE d MMM' : 'EEE d MMM yyyy');

/** "3 Dec", and "3 Dec 2025" in another year than `now`'s. */
export const shortDay = (at: number | Date, now: number | Date = Date.now()) => format(at, sameYear(at, now) ? 'd MMM' : 'd MMM yyyy');

/** A calendar button's full accessible name. */
export const longDay = (at: number | Date) => format(at, 'EEEE d MMMM yyyy');

/** Calendar headings use the full month. Shorten it on an axis or in a range. */
export const monthYear = (at: number | Date, width: 'long' | 'short' = 'long') =>
  format(at, width === 'long' ? 'MMMM yyyy' : 'MMM yyyy');

/** A calendar day has no time zone. Read the date as written, even west of UTC. */
export function calendarDay(value: string, style: 'day' | 'tick' | 'month' | 'quarter' = 'day'): string {
  const date = parseISO(value);
  if (Number.isNaN(date.getTime())) return value;
  if (style === 'quarter') return format(date, 'QQQ yyyy');
  if (style === 'month') return monthYear(date, 'short');
  if (style === 'tick') return format(date, 'd MMM');
  return day(date);
}

/** Group a feed by local days, including when the clocks change. */
export function dayHeading(at: number, now = Date.now()): string {
  const days = differenceInCalendarDays(now, at);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days > 1 && days < 7) return format(at, 'EEEE');
  return format(at, 'd MMMM yyyy');
}

/** When something came in, in as few words as say it: "16:52", "Yesterday", "Friday", "3 Dec". */
export function cameIn(at: number, now = Date.now()): string {
  const days = differenceInCalendarDays(now, at);
  return days <= 0 ? clock(at) : days < 7 ? dayHeading(at, now) : shortDay(at, now);
}

/** A calendar entry relative to the viewer's day. */
export function relativeDay(days: number): string {
  if (days === 0) return 'Today';
  if (days === 1) return 'Tomorrow';
  if (days === -1) return 'Yesterday';
  return days > 0 ? `In ${days} days` : `${-days} days ago`;
}

/** A due date in a list. */
export function dueDay(at: Date, now = new Date()): string {
  const days = differenceInCalendarDays(at, now);
  return days === 0 || days === 1 ? relativeDay(days) : shortDay(at, now);
}

/** A due date in a sentence: "Friday" within the week, where a list with a column for it says "26 Dec". */
export function dueName(at: Date, now = new Date()): string {
  const days = differenceInCalendarDays(at, now);
  return days > 1 && days < 7 ? format(at, 'EEEE') : dueDay(at, now);
}

/** A snooze time, with the date once the weekday alone would be ambiguous. */
export function when(at: number, now = Date.now()): string {
  const time = clock(at);
  if (isSameDay(at, now)) return time;
  return `${Math.abs(at - now) < 6 * DAY ? weekday(at) : weekdayDay(at, now)}, ${time}`;
}

/** Changelog weeks start on Monday. */
export function weekLabel(at: number, now = Date.now()): string {
  const monday = (t: number) => startOfWeek(t, { weekStartsOn: 1 }).getTime();
  const week = monday(at);
  const thisWeek = monday(now);
  if (week >= thisWeek) return 'This week';
  if (week === monday(thisWeek - 1)) return 'Last week';
  return `Week of ${shortDay(week, now)}`;
}

/** Only generated changes pass through here. Keep dates in comments as written. */
export function changeDates(body: string, now: number | Date = Date.now()): string {
  return body.replace(/(set the due date to )(\d{4}-\d{2}-\d{2})\b/g, (match, prefix, value) => {
    const date = parseISO(value);
    return Number.isNaN(date.getTime()) ? match : prefix + shortDay(date, now);
  });
}

/** The date `back` days before today, as the core asks for it. */
export function dateBack(now: number, back: number): string {
  const d = new Date(now);
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate() - back);
  return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
}
