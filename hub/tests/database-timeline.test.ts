import { expect, test } from 'vitest';
import { timelineDates, timelineEdit, timelineWindow } from '../shared/databaseTimeline';

test('timeline move and resize retain wall time, offset and zone and clamp crossing edges', () => {
  const values = {
    date: { start: '2026-10-08T09:30:00+05:30', end: '2026-10-10T11:00:00+05:30', timeZone: 'Asia/Kolkata' },
  };
  expect(timelineEdit(values, 'date', undefined, 'move', 4)).toEqual({
    date: { start: '2026-10-12T09:30:00+05:30', end: '2026-10-14T11:00:00+05:30', timeZone: 'Asia/Kolkata' },
  });
  expect(timelineEdit(values, 'date', undefined, 'start', 30).date).toEqual({
    ...values.date,
    start: '2026-10-10T09:30:00+05:30',
  });
  expect(timelineEdit(values, 'date', undefined, 'end', -30).date).toEqual({
    ...values.date,
    end: '2026-10-08T11:00:00+05:30',
  });
  expect(timelineDates({}, 'date')).toBeUndefined();
  expect(timelineWindow('2026-10-09')).toEqual(['2025-01-01', '2028-12-31']);
});
test('separate start and end properties move together and resize independently', () => {
  const values = {
    start: { start: '2026-10-08T10:00:00Z', timeZone: 'UTC' },
    end: { start: '2026-10-10T18:00:00Z', timeZone: 'UTC' },
  };
  expect(timelineEdit(values, 'start', 'end', 'move', 2)).toEqual({
    start: { start: '2026-10-10T10:00:00Z', timeZone: 'UTC' },
    end: { start: '2026-10-12T18:00:00Z', timeZone: 'UTC' },
  });
  expect(timelineEdit(values, 'start', 'end', 'end', 2)).toEqual({
    end: { start: '2026-10-12T18:00:00Z', timeZone: 'UTC' },
  });
  expect(timelineDates(values, 'start', 'end')).toEqual({ start: '2026-10-08', end: '2026-10-10' });
});
