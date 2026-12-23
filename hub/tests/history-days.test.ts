import { expect, test } from 'vitest';
import { count, monthDays, ridge, visibleToFilter } from '../src/history/days';
import type { TodayMoment } from '../shared/api';

test('the calendar starts with today, includes leap day and stops at the core limit', () => {
  expect(monthDays('2024-03', '2024-03-02')).toEqual(['2024-03-02', '2024-03-01']);
  expect(monthDays('2024-02', '2024-03-02')).toHaveLength(29);
  expect(monthDays('2023-01', '2024-03-02').at(-1)).toBe('2023-01-28');
});

test('an app acting for a member belongs to AIs only and system changes belong to Everyone only', () => {
  const member = { kind: 'member', name: 'Editor via Alex', app: 'Editor' };
  const event = { actor: member } as TodayMoment;
  expect(visibleToFilter(event, 'AIs')).toBe(true);
  expect(visibleToFilter(event, 'People')).toBe(false);
  const system = { actor: { kind: 'system' } } as TodayMoment;
  expect(visibleToFilter(system, 'AIs')).toBe(false);
  expect(visibleToFilter(system, 'People')).toBe(false);
  expect(visibleToFilter(system, 'Everyone')).toBe(true);
});

test('heights use the full bucket count, including the repeated hour, and stay flat for zero', () => {
  const day = (n: number) => Array.from({ length: 100 }, (_, i) => (i === 99 ? n : 0));
  expect(count(day(4))).toBe(4);
  const busy = ridge(day(1000), 1000, 490, 1);
  const quiet = ridge(day(1), 1000, 490, 1);
  const silent = ridge([], 1000, 490, 1);
  expect(busy.height).toBeGreaterThan(quiet.height);
  expect(quiet.height).toBeGreaterThan(silent.height);
  expect(silent.columns.join('')).not.toContain('NaN');
  for (const line of [busy, quiet, silent]) {
    const lengths = Array.from(line.columns.join('').matchAll(/v(\d+)\.1/g));
    expect(lengths.length).toBeGreaterThan(0);
    for (const [, length] of lengths) expect(Number(length) % line.cell).toBe(0);
  }
});
