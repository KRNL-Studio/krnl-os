import { describe, expect, it } from 'vitest';
import { cellMembers, presentValue } from '../src/databases/presentation';
import type { Property } from '../shared/databases';
import type { Id } from '../shared/api';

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
  it('names people, agents and forms from the lean member list, with a form marked so that no picker offers it', () => {
    const id = (words: string) => words as Id<'members'>;
    expect(
      cellMembers([
        { id: id('m1'), kind: 'human', name: 'Asha Rao', avatarUrl: 'https://example.com/asha.png' },
        { id: id('m2'), kind: 'agent', name: 'claude-code@rog', avatarUrl: undefined },
        { id: id('m3'), kind: 'agent', name: 'Form: Contact us', avatarUrl: undefined },
      ]),
    ).toEqual([
      { id: 'm1', name: 'Asha Rao', agent: false, url: 'https://example.com/asha.png' },
      { id: 'm2', name: 'Claude Code', agent: true, url: undefined },
      { id: 'm3', name: 'Form: Contact us', agent: true, url: undefined, form: true },
    ]);
    expect(cellMembers(undefined)).toEqual([]);
  });
});
