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

// The rule is written down above inferredProperty in shared/databaseCsv.ts. krnl-api's
// database_csv/tests.rs holds the same table, so both backends guess the same.
test.each([
  [['+44 20 7946 0958'], 'phone', undefined],
  [['+44 20 7946 0958', '020 7946 0958', '(020) 7946-0958'], 'phone', undefined],
  [['007', '012'], 'text', undefined],
  [['0123456789'], 'text', undefined],
  [['1e5'], 'text', undefined],
  [['0x1F'], 'text', undefined],
  [['Infinity'], 'text', undefined],
  [['1,5'], 'text', undefined],
  [['7 000'], 'text', undefined],
  [['+5'], 'text', undefined],
  [['1234567890123456'], 'text', undefined],
  [['123456789012345'], 'number', undefined],
  [['1,200.50', '1200.50', '0', '-3', '0.25'], 'number', undefined],
  [['1,25,000', '12,34,567'], 'number', undefined],
  [['$4.50', '$1,200'], 'number', { format: 'currency', currency: '$' }],
  [['₹ 500', '₹1,25,000'], 'number', { format: 'currency', currency: '₹' }],
  [['$4.50', '6'], 'number', undefined],
  [['$4.50', '₹6'], 'text', undefined],
  [['50%', '12.5%'], 'number', { format: 'percent' }],
  [['50%', '0.5'], 'text', undefined],
  [['', '  ', '12', ''], 'number', undefined],
  [['', ' '], 'text', undefined],
  [['12', '15', 'n/a'], 'text', undefined],
  [['2026-10-08', '2026-10-09T10:00'], 'date', undefined],
  [['20261008'], 'number', undefined],
  [['$0.0025', '$0.004'], 'number', undefined],
  [['12.5%', '1234567890123%'], 'text', undefined],
  [['2023-2024', '12-10-2026', '50000-60000'], 'text', undefined],
  [['020-7946-0958'], 'phone', undefined],
  [['+44 (0) 20 7946 0958 0958 0958 0958'], 'text', undefined],
])('a column of %j is guessed as %s', (cells, type, settings) => {
  const property = inferredProperty('Column', cells, 'p');
  expect(property.type).toBe(type);
  expect(property.settings).toEqual(settings);
});

test('an imported phone column keeps the value as it was written', () => {
  const csv = readCsv('Name,Phone,Budget\nAda,+44 20 7946 0958,1200.50\n');
  const properties = csv.headers.map((name, i) =>
    inferredProperty(
      name,
      csv.records.map((r) => r[i]),
      `p${i}`,
      i === 0,
    ),
  );
  expect(properties.map((p) => p.type)).toEqual(['title', 'phone', 'number']);
  expect(csvValues(csv.records[0], properties)).toEqual({ p0: 'Ada', p1: '+44 20 7946 0958', p2: 1200.5 });
});

test('a column named for phone numbers keeps plain digits as text', () => {
  expect(inferredProperty('Mobile', ['9876543210', '9123456780'], 'p').type).toBe('phone');
  expect(inferredProperty('WhatsApp number', ['919876543210'], 'p').type).toBe('phone');
  expect(inferredProperty('Amount', ['9876543210'], 'p').type).toBe('number');
  expect(inferredProperty('Hotel', ['9876543210'], 'p').type).toBe('number');
});

test('a phone cell is stored without the spaces round it', () => {
  const csv = readCsv('Name, Phone\nAda, +44 20 7946 0958\n');
  const phone = inferredProperty(
    csv.headers[1],
    csv.records.map((r) => r[1]),
    'p1',
  );
  expect(phone.type).toBe('phone');
  expect(csvValues(csv.records[0], [null, phone])).toEqual({ p1: '+44 20 7946 0958' });
});
