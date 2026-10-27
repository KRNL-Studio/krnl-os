import { describe, expect, it } from 'vitest';
import { bulkBatches, bulkEditable } from '../src/databases/bulk';
import { toggleChecked } from '../src/lib/selection';
import type { Property } from '../shared/databases';

describe('bulk row actions', () => {
  it('splits a bulk edit into calls of at most 500 rows', () => {
    const ids = Array.from({ length: 1001 }, (_, i) => `r${i}`);
    const batches = bulkBatches(ids, { values: { stage: 'won' } });
    expect(batches.map((b) => b.length)).toEqual([500, 500, 1]);
    expect(batches[2][0]).toEqual({ rowId: 'r1000', values: { stage: 'won' } });
  });

  it('archives checked rows with their sub-items', () => {
    expect(bulkBatches(['a'], { archive: true })).toEqual([
      [{ rowId: 'a', values: {}, archived: true, archiveChildren: true }],
    ]);
  });

  it('toggles one row, or a Shift range to the clicked row’s new state', () => {
    const ids = ['a', 'b', 'c', 'd'];
    const one = toggleChecked(new Set(), ids, 1, null, false);
    expect([...one]).toEqual(['b']);
    const range = toggleChecked(one, ids, 3, 1, true);
    expect([...range].sort()).toEqual(['b', 'c', 'd']);
    // Shift-clicking a checked row unchecks the whole range.
    expect([...toggleChecked(range, ids, 2, 3, true)]).toEqual(['b']);
  });

  it('offers only properties a value can be typed into', () => {
    const p = (type: Property['type']): Property => ({ id: type, name: type, type });
    expect(
      ['title', 'created_time', 'formula', 'files', 'relation'].map((t) => bulkEditable(p(t as Property['type']))),
    ).toEqual([false, false, false, false, false]);
    expect(
      ['status', 'select', 'text', 'date', 'checkbox', 'person'].every((t) => bulkEditable(p(t as Property['type']))),
    ).toBe(true);
  });
});
