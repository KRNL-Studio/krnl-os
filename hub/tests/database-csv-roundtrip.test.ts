import { expect, test } from 'vitest';
import Papa from 'papaparse';
import { displayValue, type Property, type Values } from '../shared/databases';
import { csvCell, csvValues, readCsv } from '../shared/databaseCsv';
import { boardMove } from '../shared/databaseViews';

test('percent values show without float noise', () => {
  const percent: Property = { id: 'p', name: 'Rate', type: 'number', settings: { format: 'percent' } };
  expect(displayValue(0.29, percent)).toBe('29%');
  expect(displayValue(0.07, percent)).toBe('7%');
  expect(displayValue(0.125, percent)).toBe('12.5%');
  expect(displayValue(0.1 + 0.2, percent)).toBe('30%');
});

test('CSV export then import gives back the same values', () => {
  const properties: Property[] = [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'amount', name: 'Amount', type: 'number' },
    { id: 'rate', name: 'Rate', type: 'number', settings: { format: 'percent' } },
    { id: 'fee', name: 'Fee', type: 'number', settings: { format: 'currency', currency: '₹' } },
    { id: 'big', name: 'Big', type: 'number', settings: { format: 'comma' } },
    { id: 'done', name: 'Done', type: 'checkbox' },
    { id: 'when', name: 'When', type: 'date' },
    { id: 'phone', name: 'Phone', type: 'phone' },
    { id: 'notes', name: 'Notes', type: 'text' },
    {
      id: 'stage',
      name: 'Stage',
      type: 'select',
      settings: { options: [{ id: 'o1', name: 'Won', color: 'green' }] },
    },
    {
      id: 'tags',
      name: 'Tags',
      type: 'multi_select',
      settings: {
        options: [
          { id: 't1', name: 'Hot', color: 'red' },
          { id: 't2', name: 'Big deal', color: 'red' },
        ],
      },
    },
    { id: 'owner', name: 'Owner', type: 'person' },
  ];
  const members = [
    { id: 'm1', name: 'Asha Rao' },
    { id: 'm2', name: 'Ben' },
  ];
  const rows: Values[] = [
    {
      title: 'Acme',
      amount: -5,
      rate: 0.29,
      fee: -1234.5,
      big: 1234567,
      done: true,
      when: { start: '2026-10-10', end: '2026-10-12' },
      phone: '+91 98765 43210',
      notes: '=SUM(A1)',
      stage: 'o1',
      tags: ['t1', 't2'],
      owner: ['m1', 'm2'],
    },
    {
      title: 'Blank',
      amount: null,
      rate: null,
      fee: null,
      big: null,
      done: false,
      when: null,
      phone: null,
      notes: null,
      stage: null,
      tags: [],
      owner: [],
    },
  ];
  const text = Papa.unparse(
    {
      fields: properties.map((p) => p.name),
      data: rows.map((row) => properties.map((p) => csvCell(row[p.id], p, members))),
    },
    { escapeFormulae: true },
  );
  const parsed = readCsv(text);
  const back = parsed.records.map((record) => csvValues(record, properties, members));
  const normal = (values: Values) =>
    Object.fromEntries(
      Object.entries(values).map(([k, v]) => [k, Array.isArray(v) && !v.length ? null : v === false ? null : v]),
    );
  expect(back.map(normal)).toEqual(rows.map(normal));
});

test('moving a card on a person board keeps the other assignees', () => {
  const owner: Property = { id: 'owner', name: 'Owner', type: 'person' };
  const row = (id: string, people: string[], order: number) => ({ _id: id, order, values: { owner: people } }) as never;
  const card = row('r1', ['asha', 'ben'], 1024);
  const peers = [card, row('r2', ['asha'], 2048)];
  expect(boardMove(card, peers[1], peers, owner, 'asha').values.owner).toEqual(['asha', 'ben']);
  expect(boardMove(card, undefined, [], owner, 'chen').values.owner).toEqual(['chen', 'ben']);
  expect(boardMove(card, undefined, [], owner, 'ben').values.owner).toEqual(['ben']);
  expect(boardMove(card, undefined, [], owner, null).values.owner).toEqual([]);
});
