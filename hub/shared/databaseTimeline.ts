import type { CellValue, Values } from './databases';
import { dayKey, reschedule } from './databaseViews';

export type DateValue = { start: string; end?: string; timeZone?: string };
export const dateValue = (value: CellValue | undefined): DateValue | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
export const dayNumber = (day: string) => Date.parse(`${day.slice(0, 10)}T00:00:00Z`) / 86400000;
export const shiftDay = (day: string, amount: number) => dayKey(new Date((dayNumber(day) + amount) * 86400000));
export function timelineWindow(anchor: string) {
  const year = Number(anchor.slice(0, 4));
  return [`${year - 1}-01-01`, `${year + 2}-12-31`];
}
export function timelineDates(values: Values, startId: string, endId?: string) {
  const start = dateValue(values[startId]);
  if (!start) return undefined;
  const end = endId ? dateValue(values[endId])?.start : start.end;
  return { start: start.start.slice(0, 10), end: (end ?? start.start).slice(0, 10) };
}
export function timelineEdit(
  values: Values,
  startId: string,
  endId: string | undefined,
  mode: 'move' | 'start' | 'end',
  amount: number,
): Values {
  const original = dateValue(values[startId]);
  const dates = timelineDates(values, startId, endId);
  if (!original || !dates) return {};
  const endDate = endId ? (dateValue(values[endId])?.start ?? original.start) : (original.end ?? original.start);
  const duration = (Date.parse(endDate) - Date.parse(original.start)) / 86400000;
  const delta =
    mode === 'start'
      ? Math.min(amount, Math.floor(duration))
      : mode === 'end'
        ? Math.max(amount, Math.ceil(-duration))
        : amount;
  const shift = (date: string) => shiftDay(date, delta) + date.slice(10);
  if (mode === 'move')
    return {
      [startId]: reschedule(original, shiftDay(dates.start, delta)),
      ...(endId
        ? { [endId]: reschedule(dateValue(values[endId]) ?? { start: original.start }, shiftDay(dates.end, delta)) }
        : {}),
    };
  if (mode === 'end' && endId)
    return {
      [endId]: { ...(dateValue(values[endId]) ?? {}), start: shift(dateValue(values[endId])?.start ?? original.start) },
    };
  if (mode === 'start' && endId) return { [startId]: reschedule(original, shiftDay(dates.start, delta)) };
  return {
    [startId]: {
      ...original,
      ...(mode === 'start'
        ? { start: shift(original.start), end: original.end ?? original.start }
        : { end: shift(original.end ?? original.start) }),
    },
  };
}
