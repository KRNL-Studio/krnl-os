// The blocks that show rows themselves: a list, a gallery, the clock, today's row to fill in, and what goes together.
import { describe, expect, test } from 'vitest';
import {
  createStaticDataSource,
  drawingFor,
  resolveBoard,
  resolveCalendar,
  resolveFactors,
  resolveGallery,
  resolveList,
  resolveLog,
  resolveTimes,
  type Resolved,
  type UiDatabaseSnapshot,
} from '../resolve';
import type { BoardViewBlock, FactorsBlock, GalleryViewBlock, ListViewBlock, LogBlock, TimeViewBlock, UiCellValue } from '../schema';

const ctx = { today: '2026-12-10', locale: 'en-IN' as const, timeZone: 'Asia/Kolkata' };
const options = (...names: string[]) => ({ options: names.map((name) => ({ id: name.toLowerCase(), name, color: 'blue' })) });
const table = (properties: UiDatabaseSnapshot['properties'], rows: Record<string, UiCellValue>[], id = 'db') => ({
  id,
  name: 'Things',
  properties: [{ id: 'name', name: 'Name', type: 'title' }, ...properties] as UiDatabaseSnapshot['properties'],
  labels: { m1: 'Asha' },
  rows: rows.map((values, i) => ({ id: `r${i}`, values })),
});
const ok = <T,>(found: Resolved<T>): T => {
  if (found.status !== 'ok') throw new Error(found.status);
  return found.data;
};

describe('a list', () => {
  const properties = [
    { id: 'note', name: 'Note', type: 'text' },
    { id: 'due', name: 'Due', type: 'date' },
    { id: 'cost', name: 'Cost', type: 'number', settings: { format: 'currency', currency: '₹' } },
    { id: 'left', name: 'Left', type: 'number' },
    { id: 'tags', name: 'Tags', type: 'multi_select', settings: options('A', 'B', 'C') },
  ] as UiDatabaseSnapshot['properties'];
  const block: ListViewBlock = { type: 'list_view', id: 'l', databaseId: 'db', propertyIds: ['name', 'note', 'due', 'cost', 'left', 'tags'] };

  test('words stand under the name, and the rest across from it, with nothing for what is empty', () => {
    const data = ok(resolveList(block, createStaticDataSource([table(properties, [{ name: 'Rent', note: 'By card', due: { start: '2026-12-12' }, cost: 1200, left: 3, tags: ['a'] }, { name: '' }])]), ctx));
    expect(data.rows[0]).toMatchObject({ title: 'Rent', under: 'By card' });
    expect(data.rows[0].ends.map((f) => [f.name, f.text, !!f.bare])).toEqual([['Due', 'In 2 days', false], ['Cost', '₹1,200', false], ['Left', '3', true], ['Tags', 'A', false]]);
    expect(data.rows[1]).toEqual({ id: 'r1', title: 'Untitled', under: '', ends: [] });
  });

  test('tags go under the name once a row has many', () => {
    const data = ok(resolveList({ ...block, propertyIds: ['tags'] }, createStaticDataSource([table(properties, [{ name: 'One', tags: ['a', 'b', 'c'] }, { name: 'Two', tags: ['a'] }])]), ctx));
    expect(data.rows.map((r) => [r.under, r.ends.length])).toEqual([['A, B, C', 0], ['A', 0]]);
  });

  test('something today says its time, and an empty list what the page says', () => {
    const today = createStaticDataSource([table(properties, [{ name: 'Call', due: { start: '2026-12-10T16:30' } }])]);
    expect(ok(resolveList({ ...block, propertyIds: ['due'] }, today, ctx)).rows[0].ends[0].text).toBe('16:30');
    const none = createStaticDataSource([table(properties, [])]);
    expect(ok(resolveList(block, none, ctx)).empty).toBe('No rows yet.');
    expect(ok(resolveList({ ...block, empty: 'All paid.' }, none, ctx)).empty).toBe('All paid.');
    expect(ok(resolveList({ ...block, filter: { propertyId: 'left', op: 'gt', value: 9 } }, today, ctx)).empty).toBe('No rows match.');
  });
});

describe('a button on each row', () => {
  const properties = [
    { id: 'due', name: 'Due', type: 'date' },
    { id: 'paid', name: 'Paid', type: 'checkbox' },
    { id: 'kind', name: 'Kind', type: 'select', settings: options('Home', 'Work') },
  ] as UiDatabaseSnapshot['properties'];
  const block: ListViewBlock = { type: 'list_view', id: 'l', databaseId: 'db', press: { label: 'Paid', values: { paid: true, due: { start: '@today' } } } };
  const pressed = (values: Record<string, UiCellValue>, press = block.press) => ok(resolveList({ ...block, press }, createStaticDataSource([table(properties, [{ name: 'Rent', ...values }])]), ctx)).rows[0].press;

  test('writes the day it is pressed, and knows what was there', () => {
    expect(pressed({ due: { start: '2026-12-01' } })).toEqual({
      label: 'Paid',
      values: { paid: true, due: { start: '2026-12-10' } },
      before: { paid: null, due: { start: '2026-12-01' } },
      done: false,
    });
  });

  test('is done when the row says all of it already', () => {
    expect(pressed({ paid: true, due: { start: '2026-12-10T09:30' } })?.done).toBe(true);
    expect(pressed({ paid: true, due: { start: '2026-12-09' } })?.done).toBe(false);
    // A box never ticked is one that is not ticked.
    expect(pressed({}, { label: 'Not yet', values: { paid: false } })?.done).toBe(true);
    expect(pressed({ kind: 'home' }, { label: 'Home', values: { kind: 'home' } })?.done).toBe(true);
  });

  test('is not there once a column it writes is gone', () => {
    expect(pressed({}, { label: 'Paid', values: { paid: true, gone: 1 } })).toBeUndefined();
  });

  test('stands beside a date too', () => {
    const data = createStaticDataSource([table(properties, [{ name: 'Rent', due: { start: '2026-12-12' } }])]);
    const { buckets } = ok(resolveCalendar({ type: 'calendar_view', id: 'c', databaseId: 'db', datePropertyId: 'due', titlePropertyId: 'name', press: { label: 'Paid', values: { paid: true } } }, data, ctx));
    expect(buckets[0].entries[0].press).toMatchObject({ values: { paid: true }, done: false });
  });
});

describe('a gallery', () => {
  test('a cover is a drawing by its name, a letter, or the first letter of its title', () => {
    expect(drawingFor(' Bolt ', 'Frankenstein')).toBe('bolt');
    expect(drawingFor('&', 'Pride and Prejudice')).toBe('&');
    expect(drawingFor('something else', 'Emma')).toBe('E');
    expect(drawingFor('', '')).toBe('?');
    // A word every object knows is no drawing.
    expect(drawingFor('constructor', 'Kim')).toBe('K');
  });

  test('its colour is written on the row or is the colour of its option, and a rating is a number or nothing', () => {
    const properties = [
      { id: 'by', name: 'By', type: 'text' },
      { id: 'ink', name: 'Ink', type: 'text' },
      { id: 'kind', name: 'Kind', type: 'select', settings: options('Novel') },
      { id: 'stars', name: 'Stars', type: 'number' },
    ] as UiDatabaseSnapshot['properties'];
    const source = createStaticDataSource([table(properties, [{ name: 'Emma', by: 'Jane Austen', ink: '#d8a13a', kind: 'novel', stars: 4 }, { name: 'Kim', ink: 'red' }])]);
    const block: GalleryViewBlock = { type: 'gallery_view', id: 'g', databaseId: 'db', captionPropertyIds: ['by'], ratingPropertyId: 'stars' };
    const cards = ok(resolveGallery({ ...block, colourPropertyId: 'ink' }, source, ctx)).cards;
    expect(cards.map((c) => [c.captions, c.colour, c.rating])).toEqual([[['Jane Austen'], '#d8a13a', 4], [[], undefined, null]]);
    expect(ok(resolveGallery({ ...block, colourPropertyId: 'kind' }, source, ctx)).cards[0].colour).toBe('blue');
  });
});

describe('the clock', () => {
  const nights = table([{ id: 'slept', name: 'Slept', type: 'date' }, { id: 'kind', name: 'Kind', type: 'select', settings: options('Night', 'Nap') }] as UiDatabaseSnapshot['properties'], [
    { name: 'a', slept: { start: '2026-12-08T23:00', end: '2026-12-09T06:00' }, kind: 'night' },
    { name: 'b', slept: { start: '2026-12-09T23:30', end: '2026-12-10T07:30' }, kind: 'night' },
    { name: 'c', slept: { start: '2026-12-10T14:00', end: '2026-12-10T14:20' }, kind: 'nap' },
    { name: 'd', slept: { start: '2026-12-10' }, kind: 'night' },
  ]);
  const meals = table([{ id: 'at', name: 'At', type: 'date' }] as UiDatabaseSnapshot['properties'], [{ name: 'Lunch', at: { start: '2026-12-10T13:10' } }], 'meals');
  const block: TimeViewBlock = { type: 'time_view', id: 't', databaseId: 'db', shows: 'day', datePropertyId: 'slept', kindPropertyId: 'kind' };

  test('a night belongs to the day it ends on, and what has no time is not on it', () => {
    const data = ok(resolveTimes(block, createStaticDataSource([nights]), ctx));
    expect(data.days.map((d) => d.spells.map((s) => [s.title, s.from, s.to, s.says]))).toEqual([
      [['b', -30, 450, '23:30 to 07:30, 8 h'], ['c', 840, 860, '14:00 to 14:20, 20 min']],
    ]);
    expect(data.kinds).toEqual(['Night', 'Nap']);
    expect(data.main).toEqual({ value: 480, formatted: '8 h', name: 'Night' });
  });

  test('many days say their average, only of the days there are', () => {
    const data = ok(resolveTimes({ ...block, shows: 'days', days: 7, target: { from: '23:00', to: '07:00' } }, createStaticDataSource([nights]), ctx));
    expect(data.days).toHaveLength(7);
    expect(data.main?.formatted).toBe('7 h 30 min');
    expect(data.target).toEqual({ from: 1380, to: 420 });
  });

  test('another table stands beside it, and one that is gone is left out', () => {
    const also = [{ databaseId: 'meals', datePropertyId: 'at', name: 'Meals' }];
    expect(ok(resolveTimes({ ...block, also }, createStaticDataSource([nights, meals]), ctx)).days[0].marks).toMatchObject([{ title: 'Meals', at: 790, says: 'At 13:10' }]);
    expect(ok(resolveTimes({ ...block, also }, createStaticDataSource([nights]), ctx)).days[0].marks).toEqual([]);
  });
});

describe("today's row", () => {
  const properties = [
    { id: 'day', name: 'Day', type: 'date' },
    { id: 'water', name: 'Water', type: 'number' },
    { id: 'mood', name: 'Mood', type: 'select', settings: options('Good', 'Bad') },
    { id: 'slept', name: 'Slept', type: 'date' },
    { id: 'walked', name: 'Walked', type: 'number' },
    { id: 'sum', name: 'Sum', type: 'formula', settings: { formula: { expression: '1', resultType: 'number' } } },
  ] as UiDatabaseSnapshot['properties'];
  const entries = [{ propertyId: 'water', most: 8, unit: 'glasses' }, { propertyId: 'mood' }, { propertyId: 'slept' }, { propertyId: 'walked', unit: 'min' }, { propertyId: 'sum' }, { propertyId: 'day' }];
  const block: LogBlock = { type: 'log_block', id: 'log', databaseId: 'db', datePropertyId: 'day', entries };
  const source = createStaticDataSource([table(properties, [{ name: 'x', day: { start: '2026-12-10' }, water: 3, slept: { start: '2026-12-09T23:00', end: '2026-12-10T06:30' }, walked: 75 }])]);

  test('each entry is filled in as its column asks, and what is worked out is not one', () => {
    const data = ok(resolveLog(block, source, ctx));
    expect(data.rowId).toBe('r0');
    expect(data.titleId).toBe('name');
    expect(data.entries.map((e) => [e.propertyId, e.how, e.say(e.value)])).toEqual([
      ['water', 'number', '3 glasses'],
      ['mood', 'one', ''],
      ['slept', 'times', '7 h 30 min'],
      ['walked', 'number', '1 h 15 min'],
    ]);
  });

  test('a day with nothing in it has no row yet', () => {
    const data = ok(resolveLog(block, source, ctx, '2026-12-09'));
    expect(data.rowId).toBeUndefined();
    expect(data.entries.every((e) => e.value === null)).toBe(true);
  });
});

describe('what goes together', () => {
  const properties = [{ id: 'day', name: 'Day', type: 'date' }, { id: 'ran', name: 'Ran', type: 'checkbox' }, { id: 'mood', name: 'Mood', type: 'number' }] as UiDatabaseSnapshot['properties'];
  const days = (...list: [boolean, number][]) => createStaticDataSource([table(properties, list.map(([ran, mood], i) => ({ day: { start: `2026-12-0${i + 1}` }, ran, mood })))]);
  const block: FactorsBlock = { type: 'factors_block', id: 'f', databaseId: 'db', propertyId: 'mood', datePropertyId: 'day', factors: [{ say: 'You ran', filter: { propertyId: 'ran', op: 'is_checked' } }] };

  test('the days with it stand beside the days without', () => {
    const [factor] = ok(resolveFactors(block, days([true, 5], [true, 4], [true, 5], [false, 2], [false, 3], [false, 2]), ctx)).factors;
    expect(factor).toMatchObject({ say: 'You ran', gap: '+2.3', more: true, same: false, days: [3, 3] });
  });

  test('two days are too few to say anything, and the same is no difference', () => {
    expect(ok(resolveFactors(block, days([true, 5], [true, 4], [false, 2], [false, 3], [false, 2]), ctx)).factors).toEqual([]);
    expect(ok(resolveFactors(block, days([true, 4], [true, 4], [true, 4], [false, 4], [false, 4], [false, 4]), ctx)).factors[0].gap).toBe('No difference');
  });

  test('it can look at the day after', () => {
    // A run on every other day, and a better mood the day after each.
    const source = days([true, 1], [false, 5], [true, 1], [false, 5], [true, 1], [false, 5], [false, 1]);
    expect(ok(resolveFactors(block, source, ctx)).factors[0].more).toBe(false);
    expect(ok(resolveFactors({ ...block, after: 1 }, source, ctx)).factors[0]).toMatchObject({ more: true, days: [3, 3] });
  });
});

describe('a board', () => {
  const properties = [{ id: 'step', name: 'Step', type: 'select', settings: options('New', 'Doing', 'Done') }, { id: 'worth', name: 'Worth', type: 'number', settings: { format: 'currency', currency: '₹' } }] as UiDatabaseSnapshot['properties'];
  const source = createStaticDataSource([table(properties, [{ name: 'a', step: 'new', worth: 250000 }, { name: 'b', step: 'new', worth: 100000 }, { name: 'c', step: 'done' }])]);
  const block: BoardViewBlock = { type: 'board_view', id: 'b', databaseId: 'db', groupByPropertyId: 'step', cardPropertyIds: ['worth'], valuePropertyId: 'worth' };

  test('each column counts and adds up its rows, and an empty one stands there to be filled', () => {
    expect(ok(resolveBoard(block, source, ctx)).columns.map((c) => [c.label, c.count, c.formattedTotal])).toEqual([['New', 2, '₹3.5 lakh'], ['Doing', 0, '₹0'], ['Done', 1, '₹0']]);
  });

  test('a column the filter lets nothing into is not on it', () => {
    const shown = (filter: BoardViewBlock['filter']) => ok(resolveBoard({ ...block, filter }, source, ctx)).columns.map((c) => c.label);
    expect(shown({ propertyId: 'step', op: 'none_of', value: ['done'] })).toEqual(['New', 'Doing']);
    expect(shown({ propertyId: 'step', op: 'equals', value: 'doing' })).toEqual(['Doing']);
    expect(shown({ op: 'or', filters: [{ propertyId: 'step', op: 'equals', value: 'new' }, { propertyId: 'worth', op: 'gt', value: 1 }] })).toEqual(['New', 'Doing', 'Done']);
  });
});
