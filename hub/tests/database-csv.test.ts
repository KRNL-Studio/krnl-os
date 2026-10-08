import { expect, test } from 'vitest';
import { readCsv, inferredProperty, csvValues } from '../shared/databaseCsv';

test('CSV inference and mapping preserve quoted fields, Indian numbers, dates and keys', () => {
  const csv = readCsv('Name,Quote,Email,Date\r\n"Acme, Ltd","₹1,25,000",lead@acme.test,2026-10-08\r\n');
  const properties = csv.headers.map((name, i) =>
    inferredProperty(
      name,
      csv.records.map((r) => r[i]),
      `p${i}`,
      i === 0,
    ),
  );
  expect(properties.map((p) => p.type)).toEqual(['title', 'number', 'email', 'date']);
  expect(csvValues(csv.records[0], properties)).toEqual({
    p0: 'Acme, Ltd',
    p1: 125000,
    p2: 'lead@acme.test',
    p3: { start: '2026-10-08' },
  });
  expect(() => csvValues(csv.records[0], [properties[0], properties[0]])).toThrow('one column');
});
test('duplicate/empty headers become distinct and malformed records are rejected', () => {
  expect(readCsv('Name,Name,\nA,B,C').headers).toEqual(['Name', 'Name (2)', 'Column 3']);
  expect(() => readCsv('Name\nA,B')).toThrow('more cells');
  expect(() => csvValues(['perhaps'], [{ id: 'yes', name: 'Approved', type: 'checkbox' }])).toThrow('Yes or No');
});
