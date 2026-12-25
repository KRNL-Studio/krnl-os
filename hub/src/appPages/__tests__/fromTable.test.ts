import { describe, expect, test } from 'vitest';
import { checkUiPageSpec, createStaticDataSource, resolveCover, walkBlocks, type UiBlock } from '@/components/intelligent-ui';
import type { Property } from '../../../shared/databases';
import { databaseIdsOf } from '../core';
import { appOfTable, type AppTable } from '../fromTable';

const options = (...groups: ('todo' | 'done')[]) => ({ options: groups.map((group, i) => ({ id: `o${i}`, name: `Option ${i}`, color: 'gray', group })) });
const column = (id: string, type: Property['type'], name = id, settings?: Property['settings']) => ({ id, name, type, settings });
const table = (...properties: ReturnType<typeof column>[]): AppTable => ({ _id: 'db1', name: '  Deals  ', properties });
const title = column('title', 'title');

/** Its blocks, by id. Every app a table makes passes the checks any app does, and reads that table alone. */
function blocks(of: AppTable) {
  const spec = appOfTable(of);
  const checked = checkUiPageSpec(spec);
  expect(checked.ok ? [] : checked.errors).toEqual([]);
  expect(databaseIdsOf(spec)).toEqual(['db1']);
  const all: Record<string, UiBlock & Record<string, unknown>> = {};
  walkBlocks(spec.root, (b) => (all[b.id] = b as never));
  return { spec, all, tabs: spec.root.type === 'tabs' ? spec.root.tabs.map((t) => t.label) : [] };
}
const says = (of: AppTable, rows: Record<string, unknown>[]) => {
  const { spec } = blocks(of);
  const data = createStaticDataSource([{ id: 'db1', name: 'Deals', properties: of.properties as Property[], rows: rows.map((values, i) => ({ id: `r${i}`, values: values as never })) }]);
  return resolveCover(spec.cover, data, { today: '2026-12-25', locale: 'en-IN' });
};

describe('an app made of a table', () => {
  test('a table of names alone is counted and listed, with no tabs', () => {
    const { spec, all, tabs } = blocks(table(title));
    expect(spec.title).toBe('Deals');
    expect(tabs).toEqual([]);
    expect(Object.keys(all)).toEqual(['root', 'figures', 'rows', 'find', 'table']);
  });

  test('a table with no name, and one whose columns are not in yet, are still apps', () => {
    expect(blocks({ _id: 'db1', name: ' ' }).spec.title).toBe('Untitled table');
    expect(blocks({ _id: 'db1', name: 'A{b}c', properties: [title] }).spec.cover!.says[0].say).toBe('{count} in Abc');
  });

  test('a stage makes a board, a date makes months and a calendar, and money is what both add up', () => {
    const { all, tabs } = blocks(
      table(title, column('score', 'number', 'Score'), column('value', 'number', 'Value', { format: 'currency', currency: '₹' }), column('stage', 'status', 'Stage', options('todo', 'done')), column('source', 'select', 'Source', options('todo', 'todo')), column('closes', 'date')),
    );
    expect(tabs).toEqual(['Board', 'Overview', 'Dates', 'All']);
    expect(all.board).toMatchObject({ groupByPropertyId: 'stage', valuePropertyId: 'value', format: 'currency_inr', cardPropertyIds: ['score', 'source', 'closes'] });
    expect(all.months).toMatchObject({ groupByPropertyId: 'closes', valuePropertyId: 'value', aggregation: 'sum', grain: 'month' });
    expect(all.shares).toMatchObject({ groupByPropertyId: 'source' });
    expect(all.dates).toMatchObject({ datePropertyId: 'closes', titlePropertyId: 'title', badgePropertyId: 'stage' });
    expect(all.find).toMatchObject({ controls: [{ propertyId: 'stage' }, { propertyId: 'source' }] });
    // The months add the money up, so its figure is what one row is worth. A score is never added up.
    expect(all.amount_1).toMatchObject({ propertyId: 'value', aggregation: 'avg' });
    expect(all.amount_2).toMatchObject({ propertyId: 'score', aggregation: 'avg' });
  });

  test('a year or a number to call is not an amount, and a column the spec cannot name is left out', () => {
    const { all } = blocks(table(title, column('y', 'number', 'Year'), column('p', 'number', 'Phone number'), column('-odd', 'text'), ...Array.from({ length: 10 }, (_, i) => column(`t${i}`, 'text'))));
    expect(all.amount_1).toBeUndefined();
    expect(all.table).toMatchObject({ propertyIds: ['title', 'y', 'p', 't0', 't1', 't2', 't3', 't4'] });
  });

  test('a formula counts as what it works out, and a time a row was made is a day but not a plan', () => {
    const { all, tabs } = blocks(table(title, column('total', 'formula', 'Total', { formula: { expression: '1', resultType: 'number' } }), column('made', 'created_time')));
    expect(all.months).toMatchObject({ groupByPropertyId: 'made', valuePropertyId: 'total' });
    expect(tabs).toEqual(['Overview', 'All']);
  });

  test('it says what is left to do where the table knows what is done, and otherwise how much there is', () => {
    const staged = table(title, column('stage', 'status', 'Stage', options('todo', 'done')));
    expect(says(staged, [{ stage: 'o0' }, { stage: 'o1' }, {}])).toEqual({ headline: '2 still to do', line: '3 in Deals in all.' });
    expect(says(staged, [{ stage: 'o1' }])).toEqual({ headline: 'Nothing left to do', line: '1 in Deals in all.' });
    const priced = table(title, column('value', 'number', 'Value', { format: 'currency', currency: '$' }));
    expect(says(priced, [{ value: 10 }, { value: 20 }])).toEqual({ headline: '2 in Deals', line: '$30 in all.' });
  });
});
