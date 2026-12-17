// Dates and times are written one way on every machine (src/lib/dates.ts): day first, a 24-hour clock, and "just
// now" rather than "0 seconds ago".
import { expect, test } from 'vitest';
import { ago, clock, day, shortDay, stamp, weekday, weekdayDay } from '../src/lib/dates';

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
  expect(clock(NOW)).toBe('14:05');
  expect(stamp(NOW)).toBe('1 Dec 2026, 14:05');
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
