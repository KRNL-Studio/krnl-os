import { expect, test } from 'vitest';
import { readCsv, inferredProperty, csvValues } from '../shared/databaseCsv';
import { parseCell, type Property } from '../shared/databases';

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

test('spreadsheet numbers stay lenient while text from a program is read strictly (KOB-34)', () => {
  const amount: Property = { id: 'a', name: 'Amount', type: 'number' };
  // People and exports write "1,25,000" and "7 000"; CSV and pasted cells keep reading them.
  expect(parseCell('1,25,000', amount)).toBe(125000);
  expect(parseCell('7 000', amount)).toBe(7000);
  expect(parseCell('50%', amount)).toBe(0.5);
  expect(() => parseCell('1,25,000', amount, { strict: true })).toThrow(/plain number/);
  expect(() => parseCell('7 000', amount, { strict: true })).toThrow(/plain number/);
  expect(parseCell('1250.75', amount, { strict: true })).toBe(1250.75);
  expect(parseCell('', amount, { strict: true })).toBeNull();
});

test('blank person tokens never match a carried member without a name', () => {
  const person = { id: 'person', name: 'People', type: 'person' } as const;
  expect(csvValues(['Known,  ,nameless'], [person], [
    { id: 'nameless' },
    { id: 'known-id', name: 'Known' },
  ])).toEqual({ person: ['known-id', 'nameless'] });
  expect(csvValues([' , , '], [person], [{ id: 'blank', name: '' }])).toEqual({ person: [] });
});
