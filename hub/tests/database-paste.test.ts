import { expect, test } from 'vitest';
import { api } from '../shared/api';
import type { Property } from '../shared/databases';
import { pasteRange } from '../src/databases/clipboard';
import { setup, signIn } from './setup';

test('pasted fractional dates round to the correct millisecond in a view', async () => {
  const owner = await signIn(setup(), 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Test' });
  const properties: Property[] = [{ id: 'title', name: 'Name', type: 'title' }];
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Dates', properties });
  const date: Property = { id: 'date', name: 'Date', type: 'date' };
  await owner.mutation(api.databases.properties, { databaseId, properties: [...properties, date] });
  const text = '2026-11-21T10:00:00.0009999Z';
  const [pasted] = pasteRange(text, [date], 0);
  expect(pasted).toEqual({ date: { start: text } });
  const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Pasted', ...pasted }] });
  for (const [millisecond, hits] of [
    ['000', []],
    ['001', ids],
  ] as const) {
    const view = await owner.query(api.databases.view, {
      databaseId,
      request: {
        filters: {
          op: 'and',
          filters: [{ propertyId: 'date', op: 'equals', value: { start: `2026-11-21T10:00:00.${millisecond}Z` } }],
        },
      },
    });
    expect(view.rows.map((r) => r._id)).toEqual(hits);
  }
});
