import { expect, test } from 'vitest';
import { readCsv, inferredProperty, csvValues } from '../shared/databaseCsv';
import { displayValue, parseCell, type Property } from '../shared/databases';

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
  expect(csvValues(['Known,  ,nameless'], [person], [{ id: 'nameless' }, { id: 'known-id', name: 'Known' }])).toEqual({
    person: ['known-id', 'nameless'],
  });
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

// The same table is in database_csv/tests.rs. A word in a name ends at an underscore or where a lower-case letter
// meets a capital, so phone_number and PhoneNumber are phone names; Hotel and Telegram are not. Only ASCII letters
// change case: the Rust side once folded the long s (ſ) into an s, so "whatſapp" was a phone name there only.
test.each([
  ['Mobile', ['9876543210', '9123456780'], 'phone'],
  ['WhatsApp number', ['919876543210'], 'phone'],
  ['phone_number', ['9876543210'], 'phone'],
  ['PhoneNumber', ['9876543210'], 'phone'],
  ['mobile_no', ['9876543210'], 'phone'],
  ['homePhone', ['9876543210'], 'phone'],
  ['TEL', ['9876543210'], 'phone'],
  ['Téléphone', ['9876543210'], 'phone'],
  ['Phone2', ['9876543210'], 'phone'],
  ['Phones', ['9876543210'], 'phone'],
  ['MOBILES', ['9876543210'], 'phone'],
  ['WhatsApps', ['9876543210'], 'phone'],
  ['homePhonesList', ['9876543210'], 'phone'],
  ['2nd mobile', ['9876543210'], 'phone'],
  ['iPhone', ['9876543210'], 'phone'],
  ['Hôtel', ['9876543210'], 'phone'],
  ['Amount', ['9876543210'], 'number'],
  ['Hotel', ['9876543210'], 'number'],
  ['HOTEL', ['9876543210'], 'number'],
  ['hotel2', ['9876543210'], 'number'],
  ['Telegram', ['9876543210'], 'number'],
  ['Telstra', ['9876543210'], 'number'],
  ['Phoness', ['9876543210'], 'number'],
  ['Cell', ['9876543210'], 'number'],
  ['Contact no', ['9876543210'], 'number'],
  ['whatſapp', ['9876543210'], 'number'],
  ['電話', ['9876543210'], 'number'],
])('a column named %j with %j reads plain digits as %s', (name, cells, type) => {
  expect(inferredProperty(name, cells, 'p').type).toBe(type);
});

// A column named for phone numbers holds Phone values or text. One value that is not phone shaped used to let the
// whole column fall through to Number, which drops a leading zero and a plus sign.
test.each([
  [['9876543210', '12'], 'text'],
  [['9876543210', 'n/a'], 'text'],
  [['12', '15'], 'text'],
  [['+44 20 7946 0958', '9876543210'], 'phone'],
])('a column named Phone with %j is %s, never a Number', (cells, type) => {
  expect(inferredProperty('Phone', cells, 'p').type).toBe(type);
  expect(inferredProperty('phone_number', cells, 'p').type).toBe(type);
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

// A Number keeps the value, 1200.5, and a currency format shows it with its sign and two decimals wherever a cell,
// card or list shows it (presentValue hands a Number to displayValue). A column with no currency sign is plain.
test('an imported currency column shows two decimals; a plain one shows the number', () => {
  const csv = readCsv('Name,Budget,Plain\nAda,"$1,200.50","1,200.50"\nBo,$300,300\n');
  const [, budget, plain] = csv.headers.map((name, i) =>
    inferredProperty(
      name,
      csv.records.map((r) => r[i]),
      `p${i}`,
      i === 0,
    ),
  );
  const values = csvValues(csv.records[0], [null, budget, plain]);
  expect(values).toEqual({ p1: 1200.5, p2: 1200.5 });
  expect(displayValue(values.p1, budget)).toBe('$1,200.50');
  expect(displayValue(values.p2, plain)).toBe('1200.5');
});
