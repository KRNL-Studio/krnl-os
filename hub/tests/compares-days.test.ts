import { expect, test } from 'vitest';
import { comparesDays, type Filter } from '../shared/databases';

// Only a filter that compares days is asked for with the viewer's day and time zone.
test.each<[string, Filter | undefined, boolean]>([
  ['no filter', undefined, false],
  ['a word', { propertyId: 'name', op: 'contains', value: 'October' }, false],
  ['a choice', { propertyId: 'stage', op: 'any_of', value: ['a', 'b'] }, false],
  ['an empty date', { propertyId: 'due', op: 'empty' }, false],
  [
    'a moment, which is the same everywhere',
    { propertyId: 'due', op: 'gt', value: { start: '2026-10-08T09:30:00Z' } },
    false,
  ],
  ['today', { propertyId: 'due', op: 'is_today' }, true],
  ['the past week', { propertyId: 'made', op: 'within_past', value: 7 }, true],
  ['a day', { propertyId: 'due', op: 'equals', value: '2026-10-08' }, true],
  ['a day with its end', { propertyId: 'due', op: 'lte', value: { start: '2026-10-08' } }, true],
  [
    'a day deep in a group',
    { op: 'and', filters: [{ op: 'or', filters: [{ propertyId: 'due', op: 'before_today' }] }] },
    true,
  ],
])('%s', (_name, filter, expected) => expect(comparesDays(filter)).toBe(expected));
