import { describe, expect, it } from 'vitest';
import {
  dateFromInput,
  dateInputValue,
  isEmptyValue,
  nextOptionColour,
  optionSwatch,
  recordGroup,
  relativeDate,
} from '../src/databases/presentation';
import type { Property } from '../shared/databases';

const prop = (type: Property['type'], settings?: Property['settings']): Property => ({
  id: type,
  name: type,
  type,
  settings,
});

describe('record page helpers', () => {
  it('snaps stored option colours to the shared swatches and gives new options a free colour', () => {
    expect(optionSwatch('#1f5fbf').name).toBe('Blue');
    expect(optionSwatch('#3b82f6').name).toBe('Blue');
    expect(optionSwatch(undefined).name).toBe('Gray');
    const used = [{ color: '#1f5fbf' }, { color: '#5b3fd6' }];
    // Blue and Violet are taken, so the first free swatch in palette order is Gray.
    expect(nextOptionColour(used)).toBe('#6e6878');
    expect(nextOptionColour([])).toBe('#6e6878');
  });

  it('groups properties by type, with automatic and formula properties under Advanced', () => {
    expect(recordGroup(prop('date'))).toBe('dates');
    expect(recordGroup(prop('person'))).toBe('people');
    expect(recordGroup(prop('relation'))).toBe('people');
    expect(recordGroup(prop('text'))).toBe('details');
    expect(recordGroup(prop('formula', { formula: { expression: '1', resultType: 'number' } }))).toBe('advanced');
    expect(recordGroup(prop('created_time'))).toBe('advanced');
    expect(recordGroup(prop('unique_id'))).toBe('advanced');
  });

  it('treats only missing, blank and empty-list values as empty', () => {
    expect(isEmptyValue(null)).toBe(true);
    expect(isEmptyValue('')).toBe(true);
    expect(isEmptyValue([])).toBe(true);
    expect(isEmptyValue(false)).toBe(false);
    expect(isEmptyValue(0)).toBe(false);
    expect(isEmptyValue(['a'])).toBe(false);
  });

  it('labels dynamic template dates and never throws on them', () => {
    expect(relativeDate('@today')).toBe('Today');
    expect(relativeDate('@now')).toBe('Now');
    expect(relativeDate('not a date')).toBe('not a date');
    expect(relativeDate(new Date(Date.now() - 3 * 86_400_000).toISOString())).toMatch(/ago$/);
  });

  it('keeps the instant of an untouched timestamp when its field is committed unchanged', () => {
    const stored = '2026-10-10T09:30:00Z';
    const input = dateInputValue(stored, true);
    // Blurring without a change keeps the stored text, so the instant cannot move.
    expect(input).not.toBe('');
    const committed = dateFromInput(input, true)!;
    expect(new Date(committed).getTime()).toBe(new Date(stored).getTime());
  });

  it('reads date-only values without time and rejects an unreadable date', () => {
    expect(dateInputValue('2026-10-10', false)).toBe('2026-10-10');
    expect(dateFromInput('', false)).toBeNull();
    expect(dateFromInput('2026-10-10', false)).toBe('2026-10-10');
    expect(() => dateFromInput('10/10/2026', false)).toThrow('Enter a date');
    expect(() => dateFromInput('2026-10-10', true)).toThrow('Enter a date and time');
  });
});
