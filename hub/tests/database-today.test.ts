// The database calendar and timeline go by the viewer's own day: their Today button, where they open, and the
// today line. The UTC day is yesterday in India before 05:30, and tomorrow in New York after 19:00.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { localDay } from '../shared/databases';

const zone = process.env.TZ;
afterEach(() => {
  vi.useRealTimers();
  // Unset stays unset: assigning undefined would leave the string "undefined".
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

test("the viewer's day is their own zone's, not UTC's", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-11T02:00:00Z'));
  process.env.TZ = 'America/New_York';
  expect(localDay()).toBe('2026-12-10');
  vi.setSystemTime(new Date('2026-11-30T20:00:00Z'));
  process.env.TZ = 'Asia/Kolkata';
  expect(localDay()).toBe('2026-12-01');
});

test("the database screens take today from the viewer's day", () => {
  const dir = join(__dirname, '../src/databases');
  const utcToday = /new Date\(\)\.toISOString\(\)\.slice\(0, 10\)/;
  const offenders = readdirSync(dir)
    .filter((f) => /\.tsx?$/.test(f))
    .filter((f) => utcToday.test(readFileSync(join(dir, f), 'utf8')));
  expect(offenders).toEqual([]);
});
