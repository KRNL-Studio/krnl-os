import { describe, expect, it } from 'vitest';
import { presentValue } from '../src/databases/presentation';
import type { Property } from '../shared/databases';

const number: Property = { id: 'n', name: 'Amount', type: 'number', settings: { format: 'currency', currency: '₹' } };
describe('database presentation', () => {
  it('keeps number formats for values and totals, including computed numbers', () => {
    expect(presentValue(15000, number)).toBe('₹15,000.00');
    expect(presentValue(6850000, number)).toBe('₹68,50,000.00');
    expect(
      presentValue(15000, {
        ...number,
        type: 'formula',
        settings: { formula: { expression: '15000', resultType: 'number' } },
      }),
    ).toBe('15,000');
    expect(
      presentValue(15000, {
        ...number,
        type: 'formula',
        settings: { ...number.settings, formula: { expression: '15000', resultType: 'number' } },
      }),
    ).toBe('₹15,000.00');
  });
  it('makes dates and system timestamps readable without changing raw editing/export values', () => {
    expect(presentValue({ start: '2020-10-02', end: '2020-10-09' }, { id: 'date', name: 'Date', type: 'date' })).toBe(
      '2 Oct 2020 – 9 Oct 2020',
    );
    expect(
      presentValue(new Date(2020, 9, 9, 3, 3).getTime(), { id: 'created', name: 'Created', type: 'created_time' }),
    ).toBe('9 Oct 2020, 03:03');
    expect(presentValue(null, number)).toBe('');
  });
});
