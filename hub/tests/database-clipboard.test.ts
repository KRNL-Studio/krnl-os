import { expect, test } from 'vitest';
import { copyRange, pasteRange } from '../src/databases/clipboard';
import type { DatabaseRow, Property } from '../shared/databases';
const properties: Property[] = [{ id: 'title', name: 'Name', type: 'title' }, { id: 'amount', name: 'Amount', type: 'number' }, { id: 'auto', name: 'Created', type: 'created_time' }];
test('quoted Sheets ranges preserve tabs/newlines, numbers, selection direction and automatic columns', () => {
  const values = pasteRange('"Acme\tIndia"\t₹1,000\tignore\n"Line\none"\t2\tignore', properties, 0);
  expect(values).toEqual([{ title: 'Acme\tIndia', amount: 1000 }, { title: 'Line\none', amount: 2 }]);
  const rows = values.map((values) => ({ values } as DatabaseRow));
  const text = copyRange(rows, properties, { row: 1, column: 1 }, { row: 0, column: 0 });
  expect(pasteRange(text, properties, 0)).toEqual(values);
  expect(() => pasteRange('Bad\tno number', properties, 0)).toThrow('number');
});
