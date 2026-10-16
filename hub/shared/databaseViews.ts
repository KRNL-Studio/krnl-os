import type { CellValue, DatabaseRow, Property, Values } from './databases';

export const dayKey = (date: Date) => date.toISOString().slice(0, 10);
export function calendarDays(anchor: string, mode: 'month' | 'week') {
  const date = new Date(`${anchor}T00:00:00Z`);
  if (mode === 'month') date.setUTCDate(1);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return Array.from({ length: mode === 'month' ? 42 : 7 }, (_, i) => dayKey(new Date(date.getTime() + i * 86400000)));
}
export function reschedule(value: CellValue | undefined, day: string): CellValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { start: day };
  const delta = new Date(`${day}T00:00:00Z`).getTime() - new Date(`${value.start.slice(0, 10)}T00:00:00Z`).getTime();
  const shift = (date: string) =>
    `${dayKey(new Date(new Date(`${date.slice(0, 10)}T00:00:00Z`).getTime() + delta))}${date.slice(10)}`;
  return { ...value, start: shift(value.start), ...(value.end ? { end: shift(value.end) } : {}) };
}
export function onDay(value: CellValue | undefined, day: string) {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    value.start.slice(0, 10) <= day &&
    (value.end ?? value.start).slice(0, 10) >= day
  );
}
export function boardMove(
  row: DatabaseRow,
  target: DatabaseRow | undefined,
  rows: DatabaseRow[],
  property: Property,
  value: CellValue,
  swimlane?: { property: Property; value: CellValue },
): { values: Values; order: number } {
  const peers = rows.filter((r) => r._id !== row._id).sort((a, b) => a.order - b.order || a._id.localeCompare(b._id));
  let index = target ? peers.findIndex((r) => r._id === target._id) : peers.length;
  if (target && rows.some((r) => r._id === row._id) && row.order < target.order) index++;
  index = Math.max(0, index);
  const before = peers[index - 1]?.order;
  const after = peers[index]?.order;
  const order =
    before !== undefined && after !== undefined
      ? (before + after) / 2
      : before !== undefined
        ? before + 1024
        : after !== undefined
          ? after - 1024
          : 1024;
  // A person board shows a card in the column of its first person. Moving it swaps only that person,
  // so the other people on the card stay. Unassigned clears them all, as the column says.
  const assign = (p: Property, v: CellValue) => {
    if (p.type !== 'person') return v;
    if (v === null) return [];
    const people = Array.isArray(row.values[p.id]) ? (row.values[p.id] as string[]) : [];
    const next = typeof v === 'string' ? v : Array.isArray(v) ? (v[0] ?? null) : null;
    if (next === null) return [];
    return [next, ...people.slice(1).filter((id) => id !== next)];
  };
  return {
    values: {
      [property.id]: assign(property, value),
      ...(swimlane ? { [swimlane.property.id]: assign(swimlane.property, swimlane.value) } : {}),
    },
    order,
  };
}
