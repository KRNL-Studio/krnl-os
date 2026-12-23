import { describe, expect, test } from 'vitest';
import {
  asSet,
  completeCondition,
  leafRefs,
  removeAt,
  sanitizeFilter,
  valueFromText,
} from '../src/databases/filterRules';
import { chipParts } from '../src/databases/filterWords';
import { optionTone } from '../src/databases/optionTone';
import type { Filter, Property } from '../shared/databases';

const status: Property = {
  id: 'status',
  name: 'Status',
  type: 'status',
  settings: { options: [{ id: 'todo', name: 'To do', color: '#8a8496' }] },
};
const due: Property = { id: 'due', name: 'Due', type: 'date' };
const count: Property = { id: 'count', name: 'Count', type: 'number' };
const title: Property = { id: 'title', name: 'Name', type: 'title' };
const properties = [status, due, count, title];

describe('filter conditions', () => {
  test('a chip names the selected day for both dates and timestamps', () => {
    const created: Property = { id: 'made', name: 'Made', type: 'created_time' };
    const at = Date.UTC(2026, 8, 3);
    expect(chipParts({ propertyId: 'made', op: 'gte', value: at }, created, []).values).toEqual(['3 Sep 2026']);
    expect(chipParts({ propertyId: 'due', op: 'gte', value: { start: '2026-09-03' } }, due, []).values).toEqual(['3 Sep 2026']);
    expect(chipParts({ propertyId: 'due', op: 'within_next', value: 1 }, due, []).values).toEqual(['1 day']);
  });

  test('a condition with no value is incomplete until its value is typed', () => {
    expect(completeCondition({ propertyId: 'status', op: 'equals', value: '' }, status)).toBe(false);
    expect(completeCondition({ propertyId: 'status', op: 'equals', value: 'todo' }, status)).toBe(true);
    expect(completeCondition({ propertyId: 'due', op: 'equals', value: '' }, due)).toBe(false);
    expect(completeCondition({ propertyId: 'due', op: 'equals', value: { start: '2026-10-10' } }, due)).toBe(true);
    expect(completeCondition({ propertyId: 'count', op: 'gt', value: Number.NaN }, count)).toBe(false);
    expect(completeCondition({ propertyId: 'title', op: 'not_empty' }, title)).toBe(true);
  });

  test('sanitizing drops incomplete conditions from a saved view and keeps the valid ones', () => {
    const saved: Filter = {
      op: 'and',
      filters: [
        { propertyId: 'due', op: 'equals', value: '' },
        { op: 'or', filters: [{ propertyId: 'status', op: 'equals', value: '' }] },
        { propertyId: 'status', op: 'equals', value: 'todo' },
      ],
    };
    expect(sanitizeFilter(saved, properties)).toEqual({
      op: 'and',
      filters: [{ propertyId: 'status', op: 'equals', value: 'todo' }],
    });
    expect(
      sanitizeFilter({ op: 'and', filters: [{ propertyId: 'due', op: 'equals', value: '' }] }, properties),
    ).toBeUndefined();
  });

  test('typed text becomes a value only when it is valid for the property', () => {
    expect(valueFromText('2026-10-10', due, 'equals')).toEqual({ start: '2026-10-10' });
    expect(valueFromText('10/10', due, 'equals')).toBeUndefined();
    expect(valueFromText('12', count, 'gt')).toBe(12);
    expect(valueFromText('', count, 'gt')).toBeUndefined();
    expect(valueFromText('  ', title, 'contains')).toBeUndefined();
  });
});

describe('option colours', () => {
  test('stored hex colours and named options map to Badge tones', () => {
    expect(optionTone('#3b82f6')).toBe('info');
    expect(optionTone('#ef4444')).toBe('blocked');
    expect(optionTone('#22c55e')).toBe('done');
    expect(optionTone('#eab308')).toBe('progress');
    expect(optionTone('blue')).toBe('info');
    expect(optionTone(' Green ')).toBe('done');
    expect(optionTone('unrecognised')).toBe('neutral');
    expect(optionTone(undefined)).toBe('neutral');
  });
});

describe('filter chips', () => {
  const nested: Filter = {
    op: 'and',
    filters: [
      { propertyId: 'status', op: 'equals', value: 'todo' },
      {
        op: 'or',
        filters: [
          { propertyId: 'due', op: 'gte', value: { start: '2026-10-01' } },
          { propertyId: 'status', op: 'not_empty' },
        ],
      },
    ],
  };

  test('each condition is listed with the path to it', () => {
    expect(leafRefs(nested).map((r) => r.path)).toEqual([[0], [1, 0], [1, 1]]);
  });

  test('removing a nested condition keeps its siblings and group', () => {
    const next = removeAt(asSet(nested), [1, 0]);
    expect(next.filters[1]).toEqual({ op: 'or', filters: [{ propertyId: 'status', op: 'not_empty' }] });
    expect(next.filters[0]).toEqual(nested.filters[0]);
  });

  test('a single condition is wrapped so it can be listed and removed', () => {
    const leaf: Filter = { propertyId: 'status', op: 'equals', value: 'todo' };
    expect(asSet(leaf)).toEqual({ op: 'and', filters: [leaf] });
    expect(asSet(undefined)).toEqual({ op: 'and', filters: [] });
  });
});
