import { expect, test } from 'vitest';
import { compareKeys, type CellValue } from '../shared/databases';

test('hierarchy paths compare lexicographically while property arrays keep PostgreSQL JSONB ordering', () => {
  const paths = [[9000], [1024, 2048], [1024], [1024, 2048, 3072], [3072]];
  const keys = paths.map((p, i) => [p, String(i)] as unknown as CellValue[]);
  expect(keys.sort((a, b) => compareKeys(a, b, { nested: true })).map((k) => k[0])).toEqual([
    [1024],
    [1024, 2048],
    [1024, 2048, 3072],
    [3072],
    [9000],
  ]);
  const a = [['a', 'b'], [1024], 'a'] as unknown as CellValue[];
  const b = [['z'], [9000], 'b'] as unknown as CellValue[];
  expect(compareKeys(a, b, { nested: true, sorts: [{ propertyId: 'tags', direction: 'asc' }] })).toBeGreaterThan(0);
  expect(compareKeys(a, b, { nested: true, sorts: [{ propertyId: 'tags', direction: 'desc' }] })).toBeLessThan(0);
  expect(compareKeys(['😀', 'a'], ['\uE000', 'b'], {})).toBeGreaterThan(0);
});
