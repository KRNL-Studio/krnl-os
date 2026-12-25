import { describe, expect, test } from 'vitest';
import { hoursOn } from '../draw/dots';
import { cellText, createStaticDataSource, resolveCalendar, resolveChart } from '../resolve';
import type { ChartBlock, UiCellValue } from '../schema';
import { addMonths, beforeWords, dayBefore, grainFor, keysOf, marksOf, soFarBefore, stretchBefore, stretchOf } from '../stretch';

/** A Thursday. */
const ctx = { today: '2026-12-10', locale: 'en-IN' as const, timeZone: 'Asia/Kolkata' };
const log = (days: Record<string, number | null>) =>
  createStaticDataSource([
    {
      id: 'log',
      name: 'Log',
      properties: [
        { id: 'name', name: 'Name', type: 'title' },
        { id: 'on', name: 'On', type: 'date' },
        { id: 'n', name: 'Amount', type: 'number' },
      ],
      rows: Object.entries(days).map(([on, n], i) => ({ id: `r${i}`, values: { name: `Row ${i}`, on: { start: on }, n } })),
    },
  ]);
const chart = (days: Record<string, number | null>, more: Partial<ChartBlock>) => {
  const found = resolveChart(
    { type: 'chart_block', id: 'c', databaseId: 'log', chartType: 'line', groupByPropertyId: 'on', valuePropertyId: 'n', aggregation: 'sum', format: 'number', over: { propertyId: 'on', last: 4, unit: 'week' }, grain: 'week', ...more },
    log(days),
    ctx,
  );
  if (found.status !== 'ok') throw new Error(found.status);
  return found.data;
};

describe('stretches of time', () => {
  test('days end today, and weeks, months and years run to their end', () => {
    expect(stretchOf({ propertyId: 'on', last: 7, unit: 'day' }, ctx.today)).toEqual({ from: '2026-12-04', to: '2026-12-10' });
    expect(stretchOf({ propertyId: 'on', last: 2, unit: 'week' }, ctx.today)).toEqual({ from: '2026-11-30', to: '2026-12-13' });
    expect(stretchOf({ propertyId: 'on', unit: 'month' }, ctx.today)).toEqual({ from: '2026-12-01', to: '2026-12-31' });
    expect(stretchOf({ propertyId: 'on', last: 2, unit: 'year' }, ctx.today)).toEqual({ from: '2025-01-01', to: '2026-12-31' });
  });

  test('a stretch is set beside as much of the one before', () => {
    const month = { propertyId: 'on', unit: 'month' } as const;
    expect(stretchBefore(month, ctx.today)).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(soFarBefore(month, ctx.today)).toEqual({ from: '2026-11-01', to: '2026-11-10' });
    // The last of a long month has no day of its own in a shorter one.
    expect(soFarBefore(month, '2026-03-31')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(dayBefore({ propertyId: 'on', last: 2, unit: 'week' }, '2026-12-10')).toBe('2026-11-26');
    expect(addMonths('2024-01-31', 1)).toBe('2024-02-29');
    expect(beforeWords(month)).toBe('last month by now');
    expect(beforeWords({ propertyId: 'on', last: 30, unit: 'day' })).toBe('the 30 days before');
    expect(beforeWords({ propertyId: 'on', unit: 'day' })).toBe('yesterday');
  });

  test('a stretch has every date in it, at a grain with room for them', () => {
    expect(keysOf({ from: '2026-11-28', to: '2026-12-02' }, 'day')).toEqual(['2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02']);
    expect(keysOf({ from: '2026-11-25', to: '2026-12-08' }, 'week')).toEqual(['2026-11-23', '2026-11-30', '2026-12-07']);
    expect(keysOf({ from: '2026-11-25', to: '2027-01-08' }, 'month')).toEqual(['2026-11', '2026-12', '2027-01']);
    expect(['2026-12-31', '2027-03-31', '2028-12-31', '2036-12-31'].map((to) => grainFor({ from: '2026-12-01', to }))).toEqual(['day', 'week', 'month', 'year']);
    expect(marksOf(keysOf({ from: '2026-12-01', to: '2026-12-31' }, 'day'), 'day').map((m) => m.label)).toEqual(['1 Dec', '11 Dec', '21 Dec', '31 Dec']);
  });
});

describe('a chart over a time', () => {
  const weeks = { '2026-11-17': 10, '2026-11-24': 20, '2026-12-01': 30, '2026-12-08': 5 };

  test('the week that is not over is drawn as still to come, and says so', () => {
    const { series, time, key } = chart(weeks, {});
    expect(series.map((p) => p.value)).toEqual([10, 20, 30, 5]);
    expect(time).toMatchObject({ until: 2 / 3, filling: true });
    expect(key).toBe('This week is still filling up.');
  });

  test('an average has no such week, and columns point at it instead', () => {
    expect(chart(weeks, { aggregation: 'avg' })).toMatchObject({ time: { until: 1 } });
    expect(chart(weeks, { aggregation: 'avg' }).key ?? '').not.toContain('filling');
    expect(chart(weeks, { chartType: 'bar' }).time).toMatchObject({ until: 1 });
    expect(chart(weeks, { chartType: 'bar' }).time?.filling).toBeUndefined();
  });

  test('a month that adds up runs to today, beside the month before', () => {
    const { series, time, note, key } = chart({ '2026-11-02': 100, '2026-11-20': 400, '2026-12-01': 50, '2026-12-09': 200 }, { running: true, over: { propertyId: 'on', unit: 'month' }, grain: undefined });
    expect(series).toHaveLength(31);
    expect([series[0].value, series[8].value, series[30].value]).toEqual([50, 250, 250]);
    expect(time?.until).toBeCloseTo(9 / 30);
    expect(time?.filling).toBeUndefined();
    expect([time?.before?.[0], time?.before?.[1], time?.before?.[29]]).toEqual([0, 100, 500]);
    // Beside the first ten days of November, and not all of it.
    expect(note).toBe('150 more than last month by now');
    expect(key).toBe('The thin line is last month.');
  });

  test('a day nothing was entered on is between its neighbours in an average, and is no point of its own', () => {
    const { series } = chart({ '2026-12-07': 6, '2026-12-09': 8 }, { chartType: 'trend', aggregation: 'avg', over: { propertyId: 'on', last: 4, unit: 'day' }, grain: 'day' });
    expect(series.map((p) => [p.value, !!p.none])).toEqual([[6, false], [7, true], [8, false], [8, true]]);
    expect(series[1].formatted).toBe('Nothing entered');
  });
});

test('an average begins with the first reading there is, and a total with the first date asked for', () => {
  const lately = { '2026-12-01': 6, '2026-12-08': 5 };
  const over = { propertyId: 'on', last: 12, unit: 'week' } as const;
  expect(chart(lately, { aggregation: 'avg', over }).series.map((p) => [p.key, p.value])).toEqual([['2026-11-30', 6], ['2026-12-07', 5]]);
  expect(chart(lately, { over }).series).toHaveLength(12);
  // One reading is still a line, from the week before it.
  expect(chart({ '2026-12-08': 5 }, { aggregation: 'avg', over }).series.map((p) => !!p.none)).toEqual([true, false]);
  // With something to set it beside, both begin on the same date.
  expect(chart({ ...lately, '2026-08-04': 7 }, { aggregation: 'avg', over }).series).toHaveLength(12);
});

describe('bars in parts', () => {
  const options = { options: ['fuel', 'repair'].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1), color: 'blue' })) };
  const spent = createStaticDataSource([
    {
      id: 'log',
      name: 'Spending',
      labels: { v1: 'Red van', v2: 'Blue van' },
      properties: [
        { id: 'name', name: 'Name', type: 'title' },
        { id: 'on', name: 'On', type: 'date' },
        { id: 'n', name: 'Cost', type: 'number' },
        { id: 'kind', name: 'Kind', type: 'select', settings: options },
        { id: 'van', name: 'Van', type: 'relation', settings: { relation: { databaseId: 'vans' } } },
      ],
      rows: [
        ['2026-12-08', 60, 'fuel', ['v1']],
        ['2026-12-09', 240, 'repair', ['v2']],
        ['2026-12-01', 40, 'fuel', ['v1']],
        ['2026-12-01', 5, null, ['v9']],
      ].map(([on, n, kind, van], i) => ({ id: `r${i}`, values: { name: `Row ${i}`, on: { start: on as string }, n, kind, van } })),
    },
  ]);
  const split = (more: Partial<ChartBlock>) => {
    const found = resolveChart({ type: 'chart_block', id: 'c', databaseId: 'log', chartType: 'bar', groupByPropertyId: 'van', valuePropertyId: 'n', aggregation: 'sum', format: 'number', splitByPropertyId: 'kind', ...more }, spent, ctx);
    if (found.status !== 'ok') throw new Error(found.status);
    return found.data;
  };

  test('a bar for each linked row, and what each is made of', () => {
    const { series, parts } = split({});
    expect(series.map((p) => [p.label, p.value, p.parts?.map((q) => q.value)])).toEqual([
      ['Blue van', 240, [240, 0, 0]],
      ['Red van', 100, [0, 100, 0]],
      // One the reader cannot see has no name for them.
      ['Restricted', 5, [0, 0, 5]],
    ]);
    expect(parts?.map((p) => [p.label, p.formatted])).toEqual([['Repair', '240'], ['Fuel', '100'], ['No kind', '5']]);
  });

  test('a column for each week, with nothing in the weeks there was nothing', () => {
    const { series } = split({ groupByPropertyId: 'on', over: { propertyId: 'on', last: 3, unit: 'week' }, grain: 'week' });
    expect(series.map((p) => p.parts?.map((q) => q.value))).toEqual([[0, 0, 0], [0, 40, 5], [240, 60, 0]]);
  });

  test('a full bar is the target, and the whole of a percentage', () => {
    expect(split({}).scale.whole).toBeUndefined();
    expect(split({ target: { value: 500, label: '500 a van' } })).toMatchObject({ scale: { whole: 500 }, key: 'A full bar is 500 a van.' });
    // Past the target the longest is full again, and nothing is said of it.
    expect(split({ target: { value: 100 } }).key).toBeUndefined();
    expect(split({ aggregation: 'max', format: 'percent' }).scale.whole).toBe(1);
    expect(split({ groupByPropertyId: 'on', format: 'percent' }).scale.whole).toBeUndefined();
    // Percentages do not add up to anything.
    expect(split({}).totalWord).toBe('Total');
    expect(split({ format: 'percent' }).totalWord).toBeUndefined();
    expect(split({ aggregation: 'avg', format: 'percent' }).totalWord).toBe('Average');
  });

  test('only what adds up has parts, and one kind is no split', () => {
    expect(split({ aggregation: 'avg' }).parts).toBeUndefined();
    expect(split({ chartType: 'line', groupByPropertyId: 'on' }).parts).toBeUndefined();
    expect(split({ running: true, groupByPropertyId: 'on' }).parts).toBeUndefined();
    expect(split({ filter: { propertyId: 'kind', op: 'equals', value: 'fuel' } }).parts).toBeUndefined();
  });
});

describe('dates in words', () => {
  const on = { id: 'on', name: 'On', type: 'date' } as const;
  const said = (value: UiCellValue) => cellText(value, on, {});
  test('a day, a time on it, and from when to when', () => {
    expect(said({ start: '2027-01-06' })).toBe('6 Jan 2027');
    expect(said('2027-01-06')).toBe('6 Jan 2027');
    expect(said({ start: '2027-01-06T08:45' })).toBe('6 Jan 2027, 08:45');
    expect(said({ start: '2027-01-06T08:45', end: '2027-01-06T18:30' })).toBe('6 Jan 2027, 08:45 to 18:30');
    // A night ends on the day after, and is still one night.
    expect(said({ start: '2027-01-06T23:10', end: '2027-01-07T06:50' })).toBe('6 Jan 2027, 23:10 to 06:50');
    expect(said({ start: '2027-01-06T10:00', end: '2027-01-08T10:00' })).toBe('6 Jan 2027 to 8 Jan 2027');
    expect(said({ start: '2027-01-06', end: '2027-01-06' })).toBe('6 Jan 2027');
    expect(said({ start: '2027-01-06', end: '2027-01-08' })).toBe('6 Jan 2027 to 8 Jan 2027');
    expect(said({ start: 'soon' })).toBe('soon');
  });

  test('the agenda has the time of what has one', () => {
    const data = log({ '2026-12-10T15:00': 1, '2026-12-12': 1, '2026-12-12T09:30': 1 });
    const found = resolveCalendar({ type: 'calendar_view', id: 'c', databaseId: 'log', datePropertyId: 'on', titlePropertyId: 'name' }, data, ctx);
    if (found.status !== 'ok') throw new Error(found.status);
    expect(found.data.buckets.map((b) => [b.key, b.entries.map((e) => [e.day, e.time, e.relative])])).toEqual([
      ['today', [['2026-12-10', '15:00', 'Today']]],
      ['week', [['2026-12-12', undefined, 'In 2 days'], ['2026-12-12', '09:30', 'In 2 days']]],
    ]);
  });
});

test('the hour that Now stands on makes way for it, over midnight too', () => {
  expect(hoursOn()).toEqual([0, 360, 720, 1080]);
  expect(hoursOn(330)).toEqual([0, 720, 1080]);
  expect(hoursOn(1410)).toEqual([360, 720, 1080]);
  expect(hoursOn(600)).toEqual([0, 360, 720, 1080]);
});
