// Dates and times are written one way on every machine (src/lib/dates.ts): day first, a 24-hour clock, and "just
// now" rather than "0 seconds ago".
import { expect, test } from 'vitest';
import { ago, clock, day, stamp } from '../src/lib/dates';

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
