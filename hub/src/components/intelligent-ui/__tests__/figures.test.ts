// Figures in words, and what a cover makes of them.
import { describe, expect, test } from 'vitest';
import { resolveCover } from '../cover';
import { averageText, createStaticDataSource, formatValue, groundOf, resolveChart, resolveKpi, shortValue, type UiDataSource } from '../resolve';
import type { ChartBlock, KpiCardBlock, UiCover } from '../schema';

const ctx = { today: '2026-12-10', locale: 'en-IN' as const };

describe('figures in words', () => {
  test('minutes are hours, and big money is lakh and crore', () => {
    expect([444, 60, 5, 0, -90].map((n) => formatValue(n, 'duration'))).toEqual(['7 h 24 min', '1 h', '5 min', '0 min', '−1 h 30 min']);
    expect([1240000, 25000000, 99999, 840.4, -350000].map((n) => shortValue(n, 'currency_inr'))).toEqual(['₹12.4 lakh', '₹2.5 crore', '₹99,999', '₹840', '−₹3.5 lakh']);
    expect(shortValue(1240000, 'currency_usd', 'en-US')).toBe('$1.2M');
    expect([7.26, 71.49, 1234.5].map((n) => shortValue(n, 'number'))).toEqual(['7.3', '71.5', '1,235']);
    expect(shortValue(null, 'number')).toBe('No data');
  });

  test('an average is no more exact than it needs to be', () => {
    expect(averageText(71.4923, 'number')).toBe('71.5');
    expect(averageText(0.427, 'number')).toBe('0.43');
    expect(averageText(5321.7, 'number')).toBe('5,322');
    expect(averageText(5321.7, 'currency_inr')).toBe('₹5,322');
    expect(averageText(null, 'number')).toBe('No data');
  });

  test('a hill of what adds up stands on 0, and one of weights a little under the lowest', () => {
    expect(groundOf([70, 72])).toBeCloseTo(68.8);
    expect(groundOf([70, 72], true)).toBe(0);
    expect(groundOf([1, 9])).toBe(0);
    expect(groundOf([-3, 9])).toBe(-3);
  });
});

const spent = (rows: [string, number, string?][]) =>
  createStaticDataSource([
    {
      id: 'spent',
      name: 'Spending',
      properties: [
        { id: 'what', name: 'What', type: 'title' },
        { id: 'on', name: 'On', type: 'date' },
        { id: 'n', name: 'Amount', type: 'number', settings: { format: 'currency', currency: '₹' } },
        { id: 'kind', name: 'Kind', type: 'select', settings: { options: ['Food', 'Home', 'Fun'].map((name) => ({ id: name.toLowerCase(), name, color: 'blue' })) } },
      ],
      rows: rows.map(([on, n, kind], i) => ({ id: `r${i}`, values: { what: `Thing ${i}`, on: { start: on }, n, kind: kind ?? null } })),
    },
  ]);

describe('a figure over a time', () => {
  const block: KpiCardBlock = { type: 'kpi_card', id: 'k', title: 'Spent', databaseId: 'spent', propertyId: 'n', aggregation: 'sum', format: 'currency_inr', over: { propertyId: 'on', last: 7, unit: 'day' } };
  const kpi = (rows: [string, number][], more: Partial<KpiCardBlock> = {}) => {
    const found = resolveKpi({ ...block, ...more }, spent(rows), ctx);
    if (found.status !== 'ok') throw new Error(found.status);
    return found.data;
  };

  test('it stands beside the same time before, with a hill of its days', () => {
    const data = kpi([['2026-12-10', 300], ['2026-12-05', 200], ['2026-12-01', 400]]);
    expect(data.formatted).toBe('₹500');
    expect(data.note).toBe('₹100 more than the 7 days before');
    // A day with nothing spent is a real 0.
    expect(data.trend).toEqual([0, 200, 0, 0, 0, 0, 300]);
    expect(kpi([['2026-12-10', 300], ['2026-12-01', 301]]).note).toBe('About the same as the 7 days before');
    expect(kpi([['2026-12-10', 300]]).note).toBeUndefined();
  });

  test('a day with nothing measured is a gap in an average', () => {
    expect(kpi([['2026-12-10', 300], ['2026-12-05', 200]], { aggregation: 'avg' }).trend).toEqual([null, 200, null, null, null, null, 300]);
  });
});

test('kinds of things go largest first, and what is over is Other, last', () => {
  const block: ChartBlock = { type: 'chart_block', id: 'c', databaseId: 'spent', chartType: 'bar', groupByPropertyId: 'kind', valuePropertyId: 'n', aggregation: 'sum', format: 'currency_inr' };
  const found = resolveChart(block, spent([['2026-12-01', 10, 'food'], ['2026-12-01', 90, 'home'], ['2026-12-01', 500]]), ctx);
  if (found.status !== 'ok') throw new Error(found.status);
  // A row with no kind is told last, however much it is.
  expect(found.data.series.map((p) => p.label).slice(0, 2)).toEqual(['Home', 'Food']);
  expect(found.data.series[found.data.series.length - 1].value).toBe(500);
  expect(found.data.upright).toBe(false);
});

describe('what a cover says', () => {
  const cover: UiCover = {
    says: [
      { say: '{left} left', line: '{most} was the most.', figure: 'left', op: 'gt', value: 0 },
      { say: '{left} over', figure: 'left', op: 'lt', value: 0 },
      { say: 'What did you spend?', line: 'Add the first thing.' },
    ],
    figures: [
      { name: 'left', databaseId: 'spent', aggregation: 'sum', propertyId: 'n', leftOf: 1000 },
      { name: 'most', databaseId: 'spent', showPropertyId: 'what', sort: [{ propertyId: 'n', direction: 'desc' }] },
    ],
  };
  const words = (rows: [string, number][], more: UiCover = cover) => resolveCover(more, spent(rows), ctx);

  test('the first that is so is said, with its figures in it', () => {
    expect(words([['2026-12-01', 300], ['2026-12-02', 500]])).toEqual({ headline: '₹200 left', line: 'Thing\u00a01 was the most.' });
    expect(words([['2026-12-01', 1300]])?.headline).toBe('−₹300 over');
    expect(words([['2026-12-01', 1000]])).toEqual({ headline: 'What did you spend?', line: 'Add the first thing.' });
  });

  test('a line whose figure is not there is not said', () => {
    expect(words([])).toEqual({ headline: '₹1,000 left', line: undefined });
  });

  test('a word goes with its figure, for one and for more', () => {
    const counted: UiCover = {
      says: [{ say: '{n} {n|thing|things} bought', line: '{n|It was|They were} worth it.' }],
      figures: [{ name: 'n', databaseId: 'spent', aggregation: 'count' }],
    };
    expect(words([['2026-12-01', 5]], counted)).toEqual({ headline: '1 thing bought', line: 'It was worth it.' });
    expect(words([['2026-12-01', 5], ['2026-12-02', 5]], counted)).toEqual({ headline: '2 things bought', line: 'They were worth it.' });
    expect(words([], counted)?.headline).toBe('0 things bought');
  });

  test('it waits for its answers, and says nothing of a table that is gone', () => {
    const waiting: UiDataSource = { getDatabase: () => undefined, isPending: () => true, answer: () => undefined };
    expect(resolveCover(cover, waiting, ctx)).toBeUndefined();
    const only: UiCover = { ...cover, says: cover.says.slice(0, 2) };
    expect(resolveCover(only, createStaticDataSource([]), ctx)).toBeNull();
    expect(resolveCover(undefined, waiting, ctx)).toBeNull();
  });
});
