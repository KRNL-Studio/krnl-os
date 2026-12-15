import { expect, test } from 'vitest';
import { databaseBlockProps } from '../src/docs/databaseBlock';

// A database block's props, for a database made from the page or an existing one linked from the picker.

test('a linked database block keeps a link to the database page, so a copy or export links somewhere', () => {
  const view = { _id: 'v1', name: 'Board', config: { group: 'status' } };
  expect(databaseBlockProps({ _id: 'd1', name: 'Bugs', workspaceId: 'w1', projectId: 'p1' }, view)).toEqual({
    databaseId: 'd1',
    viewId: 'v1',
    config: '{"group":"status"}',
    databaseName: 'Bugs',
    viewName: 'Board',
    url: '/w/w1/p/p1/databases/d1',
  });
  expect(databaseBlockProps({ _id: 'd2', name: 'Hiring', workspaceId: 'w1' }, { _id: 'v2', name: 'Table' }).url).toBe(
    '/w/w1/databases/d2',
  );
});
