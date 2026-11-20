import { expect, test } from 'vitest';
import { readCsv, csvValues } from '../shared/databaseCsv';
import { importMapping } from '../shared/databaseImport';
import type { Property } from '../shared/databases';

test('Sheets and CSV share inference, header mapping, title fallback and typed values', () => {
  const properties: Property[] = [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'amount', name: 'Amount', type: 'number' },
  ];
  const csv = readCsv('amount,Name,Email,New date\n25,Acme,a@example.com,2026-10-09');
  let sequence = 0;
  const mapping = importMapping(csv, properties, () => `p${++sequence}`);
  expect(mapping.map((p) => [p.id, p.type])).toEqual([
    ['amount', 'number'],
    ['title', 'title'],
    ['p1', 'email'],
    ['p2', 'date'],
  ]);
  expect(csvValues(csv.records[0], mapping)).toEqual({
    amount: 25,
    title: 'Acme',
    p1: 'a@example.com',
    p2: { start: '2026-10-09' },
  });
  const fallback = importMapping(readCsv('Student Name,Amount\nAlex,1'), properties, () => 'fresh');
  expect(fallback.map((p) => p.id)).toEqual(['title', 'amount']);
});
