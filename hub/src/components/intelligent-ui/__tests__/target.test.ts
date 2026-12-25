import { describe, expect, test } from 'vitest';
import { createStaticDataSource, misses, resolveChart, resolveKpi } from '../resolve';
import type { ChartBlock, UiTarget } from '../schema';

const ctx = { today: '2026-12-10', locale: 'en-IN' as const };
const spent = (...amounts: number[]) =>
  createStaticDataSource([
    {
      id: 'spent',
      name: 'Spending',
      properties: [
        { id: 'what', name: 'What', type: 'title' },
        { id: 'amount', name: 'Amount', type: 'number' },
        { id: 'on', name: 'On', type: 'date' },
      ],
      rows: amounts.map((amount, i) => ({ id: `r${i}`, values: { amount, on: { start: `2026-${String(12 - i).padStart(2, '0')}-05` } } })),
    },
  ]);
const shared = { databaseId: 'spent', aggregation: 'sum', format: 'currency_inr' } as const;
const kpi = (target: UiTarget, ...amounts: number[]) => {
  const found = resolveKpi({ ...shared, type: 'kpi_card', id: 'k', title: 'Spent', propertyId: 'amount', target }, spent(...amounts), ctx);
  return found.status === 'ok' ? found.data.target?.words : found.status;
};
const chart = (more: Partial<ChartBlock>, ...amounts: number[]) => {
  const block: ChartBlock = { ...shared, type: 'chart_block', id: 'c', chartType: 'bar', groupByPropertyId: 'on', valuePropertyId: 'amount', over: { propertyId: 'on', last: 3, unit: 'month' }, grain: 'month', ...more };
  const found = resolveChart(block, spent(...amounts), ctx);
  if (found.status !== 'ok') throw new Error(found.status);
  return found.data;
};

describe('a target, and a limit to stay under', () => {
  test('a figure has some to go to a target, and some left of a limit', () => {
    expect(kpi({ value: 1000 }, 400)).toBe('₹600 to go');
    expect(kpi({ value: 1000, limit: true }, 400)).toBe('₹600 left');
    expect(kpi({ value: 1000, limit: true }, 1400)).toBe('₹400 over');
    expect(kpi({ value: 1000, limit: true }, 1000)).toBe('Reached');
  });

  test('a month that adds up says what is left of its limit', () => {
    const running = { chartType: 'line', running: true, over: { propertyId: 'on', unit: 'month' }, grain: undefined } as const;
    expect(chart({ ...running, target: { value: 1000 } }, 400).note).toBe('₹600 to go to the target');
    expect(chart({ ...running, target: { value: 1000, limit: true } }, 400).note).toBe('₹600 left of ₹1,000');
    expect(chart({ ...running, target: { value: 1000, limit: true } }, 1400).note).toBe('₹400 over the limit');
    expect(chart({ ...running, target: { value: 1000, limit: true } }, 1000).note).toBe('On the limit');
  });

  test('the grey ones are those that miss it', () => {
    expect(misses({ value: 10 }, 9)).toBe(true);
    expect(misses({ value: 10 }, 10)).toBe(false);
    expect(misses({ value: 10, limit: true }, 10)).toBe(false);
    expect(misses({ value: 10, limit: true }, 11)).toBe(true);
    expect(chart({ target: { value: 1000 } }, 400, 1200).key).toBe('Grey ones fall short of ₹1,000.');
    expect(chart({ target: { value: 1000, limit: true } }, 400, 1200).key).toBe('Grey ones went over ₹1,000.');
    expect(chart({ target: { value: 1000, limit: true } }, 400, 900).key).toBeUndefined();
  });
});
