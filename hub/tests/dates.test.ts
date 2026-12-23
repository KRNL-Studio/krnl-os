// Dates and times are written one way on every machine (src/lib/dates.ts): day first, a 24-hour clock, and "just
// now" rather than "0 seconds ago".
import { expect, test } from 'vitest';
import {
  ago,
  calendarDay,
  changeDates,
  clock,
  day,
  dayHeading,
  deletionDay,
  dueDay,
  duration,
  elapsed,
  keyDay,
  longDay,
  monthYear,
  past,
  relativeDay,
  shortAgo,
  shortDay,
  stamp,
  timeLeft,
  weekday,
  weekdayDay,
  weekLabel,
  when,
} from '../src/lib/dates';

const NOW = new Date(2026, 11, 1, 14, 5, 30).getTime();

test('under a minute is just now, never "0 seconds ago"', () => {
  expect(ago(NOW, NOW)).toBe('just now');
  expect(ago(NOW - 59_000, NOW)).toBe('just now');
  // Written a moment after the clock last ticked.
  expect(ago(NOW + 20_000, NOW)).toBe('just now');
  expect(ago(NOW - 60_000, NOW)).toBe('1 minute ago');
  expect(ago(NOW - 3 * 3_600_000, NOW)).toBe('3 hours ago');
});

test('a date is day first and a time is on a 24-hour clock', () => {
  expect(day(NOW)).toBe('1 Dec 2026');
  expect(day(NOW, 'number')).toBe('1');
  expect(clock(NOW)).toBe('14:05');
  expect(stamp(NOW)).toBe('1 Dec 2026, 14:05');
  expect(stamp(NOW, '09:30')).toBe('1 Dec 2026, 09:30');
});

test('a time ahead says how far ahead, not just now', () => {
  // An invite's expiry two days out read "just now": everything ahead of the clock did.
  expect(ago(NOW + 2 * 86_400_000, NOW)).toBe('in 2 days');
  expect(ago(NOW + 5 * 60_000, NOW)).toBe('in 5 minutes');
  expect(ago(NOW + 59_000, NOW)).toBe('just now');
});

test('each step counts whole units: never "60 minutes ago" or "24 hours ago"', () => {
  expect(ago(NOW - 59.6 * 60_000, NOW)).toBe('59 minutes ago');
  expect(ago(NOW - (24 * 3_600_000 - 60_000), NOW)).toBe('23 hours ago');
  expect(ago(NOW - 90 * 60_000, NOW)).toBe('1 hour ago');
});

test('a day and a weekday are day first, with the year only when it is another', () => {
  expect(weekday(NOW)).toBe('Tue');
  expect(weekdayDay(NOW, NOW)).toBe('Tue 1 Dec');
  expect(shortDay(NOW, NOW)).toBe('1 Dec');
  const lastYear = new Date(2025, 11, 1, 9).getTime();
  expect(weekdayDay(lastYear, NOW)).toBe('Mon 1 Dec 2025');
  expect(shortDay(lastYear, NOW)).toBe('1 Dec 2025');
});

test('events are never ahead of the clock, and only whole minutes count', () => {
  for (const offset of [-59_999, 0, 59_999, 90_000]) {
    expect(past(NOW + offset, NOW)).toBe('just now');
    expect(shortAgo(NOW + offset, NOW)).toBe('just now');
  }
  expect(past(NOW - 119_999, NOW)).toBe('1 minute ago');
  expect(ago(NOW + 60_000, NOW)).toBe('in 1 minute');
});

test('a list switches from minutes to hours, days and a date after a week', () => {
  expect(shortAgo(NOW - 60_000, NOW)).toBe('1m');
  expect(shortAgo(NOW - 3_599_999, NOW)).toBe('59m');
  expect(shortAgo(NOW - 3_600_000, NOW)).toBe('1h');
  expect(shortAgo(NOW - 86_399_999, NOW)).toBe('23h');
  expect(shortAgo(NOW - 86_400_000, NOW)).toBe('1d');
  expect(shortAgo(NOW - 7 * 86_400_000, NOW)).toBe('24 Nov');
  expect(shortAgo(new Date(2025, 11, 1).getTime(), NOW)).toBe('1 Dec 2025');
});

test('a whole day never reads as zero days when clocks go back', () => {
  // The clocks go back in New York on 1 November 2026.
  const before = Date.UTC(2026, 9, 31, 12);
  const after = before + 86_400_000;
  expect(ago(before, after)).toBe('1 day ago');
  expect(ago(after, before)).toBe('in 1 day');
  expect(timeLeft(after, before)).toBe('1 day');
  expect(ago(before, after + 86_400_000)).toBe('2 days ago');
});

test('countdowns and run durations stay positive around the first clock tick', () => {
  expect(timeLeft(NOW - 1, NOW)).toBe('less than a minute');
  expect(timeLeft(NOW + 59_999, NOW)).toBe('less than a minute');
  expect(timeLeft(NOW + 90_000, NOW)).toBe('1 minute');
  expect(elapsed(-1)).toBe('<1m');
  expect(elapsed(59_999)).toBe('<1m');
  expect(elapsed(60_000)).toBe('1m');
  expect(elapsed(64 * 60_000)).toBe('1h 04m');
  expect(elapsed(2 * 86_400_000)).toBe('2d');
});

test('fixed durations keep their units and never show a negative measurement', () => {
  expect(duration(-1, 'ms')).toBe('0 ms');
  expect(duration(12.6, 'ms')).toBe('13 ms');
  expect(duration(5, 's')).toBe('5 s');
  expect(duration(8, 'second')).toBe('8 seconds');
  expect(duration(1, 'day')).toBe('1 day');
  expect(duration(30, 'day')).toBe('30 days');
  expect(duration(1, 'year')).toBe('1 year');
});

test('a retry has seconds and a snooze names the day only when needed', () => {
  expect(clock(NOW, 'second')).toBe('14:05:30');
  expect(when(NOW, NOW)).toBe('14:05');
  expect(when(new Date(2026, 11, 2, 9).getTime(), NOW)).toBe('Wed, 09:00');
  expect(when(new Date(2026, 11, 9, 9).getTime(), NOW)).toBe('Wed 9 Dec, 09:00');
});

test('calendar headings and ticks keep a date on its own day', () => {
  expect(longDay(NOW)).toBe('Tuesday 1 December 2026');
  expect(monthYear(NOW)).toBe('December 2026');
  expect(monthYear(NOW, 'short')).toBe('Dec 2026');
  expect(calendarDay('2026-09-01')).toBe('1 Sep 2026');
  expect(calendarDay('2026-09-01', 'tick')).toBe('1 Sep');
  expect(calendarDay('2026-09', 'month')).toBe('Sep 2026');
  expect(calendarDay('2026-10-01', 'quarter')).toBe('Q4 2026');
  expect(calendarDay('invalid')).toBe('invalid');
});

test('feed headings follow local midnights and Monday starts the week', () => {
  expect(dayHeading(new Date(2026, 11, 1, 0).getTime(), NOW)).toBe('Today');
  expect(dayHeading(new Date(2026, 10, 30, 23).getTime(), NOW)).toBe('Yesterday');
  expect(dayHeading(new Date(2026, 10, 29).getTime(), NOW)).toBe('Sunday');
  expect(dayHeading(new Date(2026, 10, 24).getTime(), NOW)).toBe('24 November 2026');
  expect(weekLabel(new Date(2026, 10, 30).getTime(), NOW)).toBe('This week');
  expect(weekLabel(new Date(2026, 10, 29).getTime(), NOW)).toBe('Last week');
  expect(weekLabel(new Date(2026, 10, 18).getTime(), NOW)).toBe('Week of 16 Nov');
});

test('calendar entries count days and due dates keep the year across New Year', () => {
  expect(relativeDay(-2)).toBe('2 days ago');
  expect(relativeDay(-1)).toBe('Yesterday');
  expect(relativeDay(0)).toBe('Today');
  expect(relativeDay(1)).toBe('Tomorrow');
  expect(relativeDay(3)).toBe('In 3 days');
  const today = new Date(2026, 11, 31, 20);
  expect(dueDay(new Date(2026, 11, 31), today)).toBe('Today');
  expect(dueDay(new Date(2027, 0, 1), today)).toBe('Tomorrow');
  expect(dueDay(new Date(2027, 0, 2), today)).toBe('2 Jan 2027');
});

test('key and deletion deadlines match the UTC day in server notices', () => {
  const at = Date.UTC(2026, 8, 1, 0, 1);
  expect(deletionDay(at)).toBe('1 September 2026');
  expect(keyDay(at)).toBe('1 September 2026');
});

test('issue history gives the year only for dates outside this year', () => {
  const now = new Date(2026, 11, 22);
  expect(changeDates('set the due date to 2026-12-25', now)).toBe('set the due date to 25 Dec');
  expect(changeDates('set the due date to 2027-01-01', now)).toBe('set the due date to 1 Jan 2027');
  expect(changeDates('set the due date to 2026-02-30', now)).toBe('set the due date to 2026-02-30');
  expect(changeDates('renamed it to 2026-01-01', now)).toBe('renamed it to 2026-01-01');
});
