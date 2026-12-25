import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { answerAsk, compareText, type UiAsk, type UiDatabaseSnapshot } from '../answers';
import type { UiCellValue, UiFilter } from '../schema';
import { toMoment, type UiRow } from '../values';

/*
 * The cases the Rust core runs too (krnl-api's ui_data_tests.rs), so a preview and the app give the same answers. To
 * write them again after a rule changes: WRITE_CASES=1 npx vitest run answers.test.ts, then read the difference and
 * run the core's test.
 */
const FILE = new URL('../../../../../krnl/crates/krnl-api/src/functions/ui_data_cases.json', import.meta.url);
const TODAY = '2026-12-25';
const ZONE = 'Asia/Kolkata';

const properties = [
  { id: 'name', name: 'Name', type: 'title' },
  { id: 'on', name: 'On', type: 'date' },
  { id: 'made', name: 'Made', type: 'created_time' },
  { id: 'n', name: 'Amount', type: 'number' },
  { id: 'kind', name: 'Kind', type: 'select', settings: { options: ['b', 'a', 'c'].map((id) => ({ id, name: `Kind ${id}`, color: 'blue' })) } },
  { id: 'tags', name: 'Tags', type: 'multi_select', settings: { options: ['x', 'y', 'z'].map((id) => ({ id, name: id, color: 'blue' })) } },
  { id: 'done', name: 'Done', type: 'checkbox' },
  { id: 'who', name: 'Who', type: 'person' },
  { id: 'note', name: 'Note', type: 'text' },
] as unknown as UiDatabaseSnapshot['properties'];
const names = { m1: 'Émile', m2: 'adam', m3: 'Zoe' };

/** The same rows every time, with the odd values real tables hold. */
function sampleRows(): UiRow[] {
  let seed = 7;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const pick = <T,>(list: T[]) => list[next(list.length)];
  const day = () => new Date(Date.UTC(2026, 11, 25 - next(400))).toISOString().slice(0, 10);
  return Array.from({ length: 160 }, (_, i): UiRow => {
    const values: Record<string, UiCellValue> = { name: pick([`Day ${i}`, `day ${i}`, `Ärger ${i}`, `- ${i}`]) };
    const at = day();
    const on = pick<UiCellValue | undefined>([{ start: at }, { start: `${at}T22:40` }, { start: `${at}T20:00:00Z` }, { start: `${at}T03:15:00+02:00`, end: at }, null, undefined]);
    if (on !== undefined) values.on = on;
    values.made = Date.UTC(2026, 11, 25) - next(5e9);
    values.n = pick<UiCellValue>([next(1000) / 10, next(50), -next(20), 0.1, 1e15, null, '7']);
    values.kind = pick<UiCellValue>(['a', 'b', 'c', 'gone', null, '']);
    values.tags = pick<UiCellValue>([['x'], ['x', 'y'], ['z', 'y', 'x'], [], null]);
    values.done = pick<UiCellValue>([true, false, null]);
    values.who = pick<UiCellValue>([['m1'], ['m2'], ['m3', 'm1'], null]);
    values.note = pick<UiCellValue>([`note ${next(12)}`, 'Same', '', null]);
    return { id: `r${i}`, values };
  });
}

function sampleAsks(): Omit<UiAsk, 'databaseId'>[] {
  const all = { aggregation: 'count' } as const;
  const filters: UiFilter[] = [
    ...(['in_current_month', 'in_previous_month', 'before_today', 'on_or_before_today', 'on_or_after_today', 'empty', 'not_empty'] as const).map((op) => ({ propertyId: 'on', op })),
    ...(['within_past_days', 'within_next_days'] as const).map((op) => ({ propertyId: 'made', op, value: 30 })),
    ...(['equals', 'not_equals', 'gt', 'gte', 'lt', 'lte'] as const).flatMap((op) => [
      { propertyId: 'on', op, value: '2026-10-10' },
      { propertyId: 'made', op, value: '2026-12-01' },
      { propertyId: 'n', op, value: 10 },
    ]),
    { propertyId: 'done', op: 'is_checked' },
    { propertyId: 'done', op: 'is_unchecked' },
    { propertyId: 'done', op: 'equals', value: false },
    { propertyId: 'kind', op: 'equals', value: 'a' },
    { propertyId: 'kind', op: 'none_of', value: ['a', 'b'] },
    { propertyId: 'tags', op: 'any_of', value: ['x', 'z'] },
    { propertyId: 'tags', op: 'equals', value: 'y' },
    { propertyId: 'tags', op: 'contains', value: 'X' },
    { propertyId: 'note', op: 'contains', value: 'NOTE 1' },
    { propertyId: 'name', op: 'not_contains', value: 'ä' },
    { op: 'or', filters: [{ propertyId: 'kind', op: 'empty' }, { op: 'and', filters: [{ propertyId: 'n', op: 'gt', value: 5 }, { propertyId: 'done', op: 'is_checked' }] }] },
  ];
  const measures = (['sum', 'avg', 'min', 'max', 'count'] as const).map((aggregation) => ({ aggregation, propertyId: 'n' }));
  return [
    { measures: [all, ...measures] },
    ...filters.map((filter) => ({ filter, measures: [all, ...measures.slice(0, 2)] })),
    ...(['day', 'week', 'month', 'year', 'weekday', 'hour'] as const).flatMap((grain) => [
      { measures: measures.slice(0, 2), by: { propertyId: 'on', grain } },
      { measures: [all], by: { propertyId: 'made', grain, dates: 5 } },
    ]),
    { measures: [measures[1]], by: { propertyId: 'on', most: 4 } },
    ...['kind', 'tags', 'done', 'who', 'note', 'n'].flatMap((propertyId) => [
      { measures: [measures[0], all], by: { propertyId } },
      { measures: [measures[3]], by: { propertyId, most: 3 } },
      { by: { propertyId, most: 1 } },
    ]),
    { measures: [measures[0], all], by: { propertyId: 'on', grain: 'month', split: { propertyId: 'kind' } } },
    { measures: [all], by: { propertyId: 'kind', split: { propertyId: 'tags', most: 3 } } },
    { filter: { propertyId: 'n', op: 'gt', value: 5 }, by: { propertyId: 'who', most: 3, split: { propertyId: 'done', most: 2 } } },
    { measures: [measures[0]], by: { propertyId: 'done', split: { propertyId: 'gone' } } },
    ...properties.flatMap(({ id: propertyId }) => [
      { rows: { propertyIds: ['name'], sort: [{ propertyId, direction: 'asc' as const }], limit: 500 } },
      { rows: { propertyIds: [], sort: [{ propertyId, direction: 'desc' as const }, { propertyId: 'name', direction: 'asc' as const }], limit: 20 } },
    ]),
  ];
}

const ctx = { today: TODAY, timeZone: ZONE, locale: 'en-IN' } as const;
/** An answer as the shared cases hold it: rows by id, since what a row carries is tested on its own. */
const written = (db: UiDatabaseSnapshot, ask: Omit<UiAsk, 'databaseId'>) => {
  const answer = answerAsk(db, { databaseId: 'db', ...ask }, ctx)!;
  return JSON.parse(JSON.stringify({ ...answer, ...(answer.rows && { rows: answer.rows.map((r) => r.id) }) })) as unknown;
};

if (process.env.WRITE_CASES) {
  const rows = sampleRows();
  const db: UiDatabaseSnapshot = { id: 'db', name: 'Cases', properties, rows, labels: names };
  const byName = (id: string) => [id, Object.fromEntries(properties.find((p) => p.id === id)!.settings!.options!.map((o) => [o.id, o.name]))];
  writeFileSync(
    FILE,
    `${JSON.stringify({ today: TODAY, timeZone: ZONE, properties, names: { who: names, ...Object.fromEntries(['kind', 'tags'].map(byName)) }, rows, cases: sampleAsks().map((ask) => ({ ask, answer: written(db, ask) })) })}\n`,
  );
}

test('a preview answers as the core does', () => {
  const file = JSON.parse(readFileSync(FILE, 'utf8')) as { rows: UiRow[]; cases: { ask: Omit<UiAsk, 'databaseId'>; answer: unknown }[] };
  const db: UiDatabaseSnapshot = { id: 'db', name: 'Cases', properties, rows: file.rows, labels: names };
  expect(file.cases.length).toBeGreaterThan(80);
  for (const { ask, answer } of file.cases) expect(written(db, ask), JSON.stringify(ask)).toEqual(answer);
});

describe('when a value is', () => {
  test('is the viewer’s day and hour for an instant, and what it says for a time with no zone', () => {
    // 20:00 in London is 01:30 the next day in Delhi.
    expect(toMoment({ start: '2026-12-24T20:00:00Z' }, ZONE)).toEqual({ day: '2026-12-25', hour: 1, minute: 90 });
    expect(toMoment({ start: '2026-12-24T20:00' }, ZONE)).toEqual({ day: '2026-12-24', hour: 20, minute: 1200 });
    expect(toMoment('2026-12-24', ZONE)).toEqual({ day: '2026-12-24', hour: null });
    expect(toMoment('2026-02-31', ZONE)).toBeNull();
    expect(toMoment('soon', ZONE)).toBeNull();
  });
});

test('text sorts as a person reads it', () => {
  expect(['Day 10', 'day 2', 'Émile', 'zoe', 'Adam', '-'].sort(compareText)).toEqual(['-', 'Adam', 'day 2', 'Day 10', 'Émile', 'zoe']);
});

test('a row says whether it is done, and holds only the cells asked for', () => {
  const db: UiDatabaseSnapshot = {
    id: 'db',
    name: 'Tasks',
    properties: [
      { id: 't', name: 'Task', type: 'title' },
      { id: 's', name: 'Status', type: 'status', settings: { options: [{ id: 'end', name: 'Done', color: 'green', group: 'done' }] } },
    ],
    rows: [
      { id: 'a', values: { t: 'One', s: 'end' } },
      { id: 'b', values: { t: 'Two' } },
    ],
  };
  const answer = answerAsk(db, { databaseId: 'db', rows: { propertyIds: ['gone'], limit: 5 } }, ctx);
  expect(answer?.rows).toEqual([
    { id: 'a', title: 'One', values: {}, done: true },
    { id: 'b', title: 'Two', values: {} },
  ]);
});
