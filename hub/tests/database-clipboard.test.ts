import { expect, test } from 'vitest';
import { copyRange, pasteRange } from '../src/databases/clipboard';
import type { DatabaseRow, Property } from '../shared/databases';
const properties: Property[] = [
  { id: 'title', name: 'Name', type: 'title' },
  { id: 'amount', name: 'Amount', type: 'number' },
  { id: 'auto', name: 'Created', type: 'created_time' },
];
test('quoted Sheets ranges preserve tabs/newlines, numbers, selection direction and automatic columns', () => {
  const values = pasteRange('"Acme\tIndia"\t₹1,000\tignore\n"Line\none"\t2\tignore', properties, 0);
  expect(values).toEqual([
    { title: 'Acme\tIndia', amount: 1000 },
    { title: 'Line\none', amount: 2 },
  ]);
  const rows = values.map((values) => ({ values }) as DatabaseRow);
  const text = copyRange(rows, properties, { row: 1, column: 1 }, { row: 0, column: 0 });
  expect(pasteRange(text, properties, 0)).toEqual(values);
  expect(() => pasteRange('Bad\tno number', properties, 0)).toThrow('number');
});

test('person values copy names and pasted names resolve to workspace member IDs', () => {
  const properties: Property[] = [{ id: 'person', name: 'Owner', type: 'person' }];
  const members = [{ id: 'member-1', name: 'Rohan' }];
  const row = { values: { person: ['member-1'] } } as DatabaseRow;
  expect(copyRange([row], properties, { row: 0, column: 0 }, { row: 0, column: 0 }, members)).toBe('Rohan');
  expect(pasteRange('Rohan', properties, 0, members)).toEqual([{ person: ['member-1'] }]);
});

test('a blank line in the middle of a paste clears its cell and keeps the rows after it in place', () => {
  const note: Property[] = [{ id: 'note', name: 'Note', type: 'text' }];
  expect(pasteRange('A\n\nB', note, 0)).toEqual([{ note: 'A' }, { note: null }, { note: 'B' }]);
  // A trailing newline is the clipboard's terminator, not an extra row.
  expect(pasteRange('A\nB\n', note, 0)).toEqual([{ note: 'A' }, { note: 'B' }]);
});

test('copied negative numbers paste back as numbers', () => {
  const amount: Property[] = [{ id: 'amount', name: 'Amount', type: 'number' }];
  const row = { values: { amount: -42 } } as DatabaseRow;
  const text = copyRange([row], amount, { row: 0, column: 0 }, { row: 0, column: 0 });
  expect(text).toBe('-42');
  expect(pasteRange(text, amount, 0)).toEqual([{ amount: -42 }]);
  // The same text from another app still parses as a number.
  expect(pasteRange('-42', amount, 0)).toEqual([{ amount: -42 }]);
});

test('an option name with a comma survives a copy and paste into another select property', () => {
  const from: Property = {
    id: 'tags',
    name: 'Tags',
    type: 'multi_select',
    settings: { options: [{ id: 'o1', name: 'Design, QA', color: '#3b82f6' }] },
  };
  const to: Property = {
    id: 'labels',
    name: 'Labels',
    type: 'multi_select',
    settings: { options: [{ id: 'x9', name: 'Design, QA', color: '#ef4444' }] },
  };
  const row = { values: { tags: ['o1'] } } as DatabaseRow;
  const text = copyRange([row], [from], { row: 0, column: 0 }, { row: 0, column: 0 });
  expect(pasteRange(text, [to], 0)).toEqual([{ labels: ['x9'] }]);
  expect(pasteRange(text, [from], 0)).toEqual([{ tags: ['o1'] }]);
});

test('a number pasted into a text column keeps the format it was shown in', () => {
  const properties: Property[] = [
    { id: 'share', name: 'Share', type: 'number', settings: { format: 'percent' } },
    { id: 'price', name: 'Price', type: 'number', settings: { format: 'currency', currency: '₹' } },
    { id: 'note', name: 'Note', type: 'text' },
    { id: 'other', name: 'Other', type: 'text' },
  ];
  const row = { values: { share: 0.29, price: 1500 } } as DatabaseRow;
  const text = copyRange([row], properties, { row: 0, column: 0 }, { row: 0, column: 1 });
  // What another app gets and what a paste here gets read the same.
  expect(text).toBe('29%\t₹1,500.00');
  expect(pasteRange(text, properties, 2)).toEqual([{ note: '29%', other: '₹1,500.00' }]);
  // The same type still keeps the typed value.
  expect(pasteRange(text, properties, 0)).toEqual([{ share: 0.29, price: 1500 }]);
});
