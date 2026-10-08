import { expect, test } from 'vitest';
import { compileDatabaseView } from './databaseQuery';
import type { Property, ViewRequest } from '../../shared/databases';

test('computed sorts, relation filters and cursor keys keep property IDs and all user values parameterized', () => {
  const id = "quoted'property";
  const value = "Company's (special) value";
  const properties: Property[] = [
    { id, name: 'Company', type: 'relation' },
    { id: 'score', name: 'Score', type: 'formula', settings: { formula: { expression: '1', resultType: 'number' } } },
    {
      id: 'label',
      name: 'Label',
      type: 'formula',
      settings: { formula: { expression: '"hello"', resultType: 'text' } },
    },
  ];
  const request: ViewRequest = {
    filters: { propertyId: id, op: 'contains', value },
    sorts: [
      { propertyId: 'label', direction: 'asc' },
      { propertyId: 'score', direction: 'desc' },
    ],
    groupBy: id,
    totals: { score: 'sum' },
  };
  const first = compileDatabaseView('database-id', properties, request, 'test.documents');
  const cursorValue = "Label's cursor value";
  const cursor = Buffer.from(
    JSON.stringify({ fingerprint: first.fingerprint, keys: [cursorValue, 5, 'row-id'] }),
  ).toString('base64url');
  const next = compileDatabaseView('database-id', properties, { ...request, cursor }, 'test.documents');
  expect(next.text).not.toContain(id);
  expect(next.text).not.toContain(value);
  expect(next.text).not.toContain(cursorValue);
  expect(next.values).toContain(id);
  expect(next.values).toContain(JSON.stringify([value]));
  expect(next.values).toContain(cursorValue);
});
