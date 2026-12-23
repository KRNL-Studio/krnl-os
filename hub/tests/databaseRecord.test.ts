import { describe, expect, it } from 'vitest';
import {
  dateFromInput,
  dateInputValue,
  formatStamp,
  isEmptyValue,
  isPinned,
  recordBlock,
  undoLabel,
  withPin,
  nextOptionColour,
  defaultStatusOptions,
  optionSwatch,
  recordGroup,
  relativeDate,
} from '../src/databases/presentation';
import { displayValue, parseCell, type Property } from '../shared/databases';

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

  it('starts a new status property with one option in each group, in a shape the server accepts', () => {
    let n = 0;
    const options = defaultStatusOptions(() => `o_${++n}`);
    expect(options.map((o) => [o.name, o.group])).toEqual([
      ['Not started', 'todo'],
      ['In progress', 'in_progress'],
      ['Done', 'done'],
    ]);
    // The checks in convex/lib/databaseValues.ts: ids are keys, colours are hex, and no two options share an id.
    for (const o of options) {
      expect(o.id).toMatch(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
      expect(o.color).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
    expect(new Set(options.map((o) => o.id)).size).toBe(3);
    expect(new Set(options.map((o) => o.color)).size).toBe(3);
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

  it('lays out a row page: pinned first, then filled, empty folded, automatic in Advanced', () => {
    const properties: Property[] = [
      { id: 'name', name: 'Name', type: 'title' },
      { id: 'stage', name: 'Stage', type: 'status' },
      { id: 'company', name: 'Company', type: 'text' },
      { id: 'phone', name: 'Phone', type: 'phone' },
      { id: 'owner', name: 'Owner', type: 'person', settings: { pinned: true } as Property['settings'] },
      { id: 'notes', name: 'Notes', type: 'text', settings: { hideWhenEmpty: false } },
      { id: 'created', name: 'Created', type: 'created_time' },
      { id: 'other', name: 'Other status', type: 'status' },
    ];
    const block = recordBlock(properties, { name: 'Acme', stage: 'a', company: 'Acme Ltd', other: 'b' });
    // The title and the first status sit above the list; a second status is an ordinary property.
    expect(block.pinned.map((p) => p.id)).toEqual(['owner']);
    expect(block.filled.map((p) => p.id)).toEqual(['company', 'notes', 'other']);
    expect(block.empty.map((p) => p.id)).toEqual(['phone']);
    expect(block.advanced.map((p) => p.id)).toEqual(['created']);
    // A row just added is there to be filled in, so nothing in it is folded and its order is the database's own.
    const added = recordBlock(properties, { name: 'Untitled' }, true);
    expect(added.filled.map((p) => p.id)).toEqual(['company', 'phone', 'notes', 'other']);
    expect(added.empty).toEqual([]);
  });

  it('pins and unpins a property without touching its other settings', () => {
    const properties: Property[] = [{ id: 'notes', name: 'Notes', type: 'text', settings: { hideWhenEmpty: false } }];
    const pinned = withPin(properties, 'notes', true);
    expect(isPinned(pinned[0])).toBe(true);
    expect(pinned[0].settings?.hideWhenEmpty).toBe(false);
    const unpinned = withPin(pinned, 'notes', false);
    expect(isPinned(unpinned[0])).toBe(false);
    expect(unpinned[0].settings).toEqual({ hideWhenEmpty: false });
  });

  it('writes activity times in the app’s en-GB style', () => {
    expect(formatStamp(new Date(2026, 9, 16, 20, 50, 46).getTime())).toBe('16 Oct 2026, 20:50');
  });

  it('says how many rows an Undo reverts when the change was made to many at once', () => {
    expect(undoLabel({ batchRows: 1, batchMore: false })).toEqual({ button: 'Undo', note: '' });
    expect(undoLabel({ batchRows: 100, batchMore: false })).toEqual({
      button: 'Undo for all 100 rows',
      note: 'Made to 100 rows at once.',
    });
    expect(undoLabel({ batchRows: 500, batchMore: true }).button).toBe('Undo for all 500+ rows');
  });

  it('reads checkboxes as Yes or No, and that text parses back', () => {
    const checkbox: Property = { id: 'vip', name: 'VIP', type: 'checkbox' };
    expect(displayValue(true, checkbox)).toBe('Yes');
    expect(displayValue(false, checkbox)).toBe('No');
    expect(parseCell(displayValue(true, checkbox), checkbox)).toBe(true);
    expect(parseCell(displayValue(false, checkbox), checkbox)).toBe(false);
    // Dates stay ISO here, so copying and CSV export parse back; screens format them with presentValue.
    expect(displayValue({ start: '2026-10-16' }, { id: 'd', name: 'Due', type: 'date' })).toBe('2026-10-16');
  });
});
