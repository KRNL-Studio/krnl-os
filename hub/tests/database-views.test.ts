import { expect, test } from 'vitest';
import { boardMove, calendarDays, onDay, reschedule } from '../shared/databaseViews';
import type { DatabaseRow } from '../shared/databases';

test('calendar aligns weeks on Monday and includes crossing-month ranges', () => {
  expect(calendarDays('2026-10-08', 'week')).toEqual([
    '2026-10-05',
    '2026-10-06',
    '2026-10-07',
    '2026-10-08',
    '2026-10-09',
    '2026-10-10',
    '2026-10-11',
  ]);
  expect(calendarDays('2026-10-08', 'month')).toHaveLength(42);
  expect(onDay({ start: '2026-09-29', end: '2026-10-02' }, '2026-10-01')).toBe(true);
  expect(onDay(null, '2026-10-01')).toBe(false);
});
test('rescheduling preserves range duration, local time, offset and time zone', () => {
  expect(
    reschedule(
      { start: '2026-10-08T09:30:00+05:30', end: '2026-10-10T11:00:00+05:30', timeZone: 'Asia/Kolkata' },
      '2026-10-12',
    ),
  ).toEqual({ start: '2026-10-12T09:30:00+05:30', end: '2026-10-14T11:00:00+05:30', timeZone: 'Asia/Kolkata' });
  expect(reschedule(null, '2026-10-12')).toEqual({ start: '2026-10-12' });
});
test('board move places a card between neighbours and changes person and swimlane values', () => {
  const rows = [1, 2, 3].map((n) => ({ _id: `${n}`, order: n * 1024, values: {} }) as DatabaseRow);
  const moved = boardMove(rows[2], rows[1], rows, { id: 'owner', name: 'Owner', type: 'person' }, 'member-1', {
    property: { id: 'stage', name: 'Stage', type: 'select' },
    value: 'done',
  });
  expect(boardMove(rows[0], rows[1], rows, { id: 'stage', name: 'Stage', type: 'select' }, 'done').order).toBe(2560);
  expect(moved).toEqual({ values: { owner: ['member-1'], stage: 'done' }, order: 1536 });
  expect(
    boardMove(rows[0], undefined, [], { id: 'stage', name: 'Stage', type: 'select' }, null).values.stage,
  ).toBeNull();
});
