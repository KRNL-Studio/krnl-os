import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import type { Filter, Property, ViewRequest } from '../shared/databases';

const TODAY = '2026-10-11';
const option = (id: string, name: string, color = 'blue') => ({ id, name, color });
const properties: Property[] = [
  { id: 'title', name: 'Name', type: 'title' },
  {
    id: 'status',
    name: 'Status',
    type: 'status',
    settings: { options: [option('new', 'New'), option('doing', 'Doing', 'orange'), option('done', 'Done', 'green')] },
  },
  {
    id: 'tags',
    name: 'Tags',
    type: 'multi_select',
    settings: { options: [option('design', 'Design'), option('backend', 'Backend', 'purple'), option('ops', 'Ops')] },
  },
  { id: 'due', name: 'Due', type: 'date' },
  { id: 'amount', name: 'Amount', type: 'number' },
  { id: 'created', name: 'Created', type: 'created_time' },
];

async function seeded() {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Work', properties });
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      { title: 'A', status: 'new', tags: ['design'], due: { start: '2026-10-11' }, amount: 1 },
      { title: 'B', status: 'doing', tags: ['backend', 'ops'], due: { start: '2026-10-08' }, amount: 2 },
      { title: 'C', status: 'done', tags: [], due: { start: '2026-09-20' }, amount: 3 },
      { title: 'D', status: 'new', tags: ['ops'], due: { start: '2026-10-14' }, amount: 4 },
      { title: 'E', status: 'done', tags: ['design', 'backend'], amount: 5 },
    ],
  });
  const title = async (filters: Filter | undefined, today = TODAY) => {
    const request: ViewRequest = { filters, sorts: [{ propertyId: 'amount', direction: 'asc' }], today };
    const page = await owner.query(api.databases.view, { databaseId, request });
    return page.rows.map((row) => row.values.title);
  };
  return { t, owner, workspaceId, databaseId, ids, title };
}

test('is any of and is none of match option values, single and multiple, and empty values', async () => {
  const { title } = await seeded();
  expect(await title({ propertyId: 'status', op: 'any_of', value: ['new', 'doing'] })).toEqual(['A', 'B', 'D']);
  expect(await title({ propertyId: 'status', op: 'none_of', value: ['new', 'doing'] })).toEqual(['C', 'E']);
  expect(await title({ propertyId: 'status', op: 'any_of', value: ['done'] })).toEqual(['C', 'E']);
  expect(await title({ propertyId: 'tags', op: 'any_of', value: ['backend'] })).toEqual(['B', 'E']);
  expect(await title({ propertyId: 'tags', op: 'any_of', value: ['design', 'ops'] })).toEqual(['A', 'B', 'D', 'E']);
  // Rows with no tags have none of them, so they stay in "none of".
  expect(await title({ propertyId: 'tags', op: 'none_of', value: ['backend', 'ops'] })).toEqual(['A', 'C']);
});

test('relative day conditions count from the viewer day, both ways, and skip empty dates', async () => {
  const { title } = await seeded();
  expect(await title({ propertyId: 'due', op: 'within_past', value: 7 })).toEqual(['A', 'B']);
  expect(await title({ propertyId: 'due', op: 'within_next', value: 7 })).toEqual(['A', 'D']);
  expect(await title({ propertyId: 'due', op: 'within_next', value: 2 })).toEqual(['A']);
  expect(await title({ propertyId: 'due', op: 'before_today' })).toEqual(['B', 'C']);
  expect(await title({ propertyId: 'due', op: 'after_today' })).toEqual(['D']);
  expect(await title({ propertyId: 'due', op: 'is_today' })).toEqual(['A']);
  // The same rule on another day moves with it.
  expect(await title({ propertyId: 'due', op: 'is_today' }, '2026-10-14')).toEqual(['D']);
  expect(await title({ propertyId: 'due', op: 'within_past', value: 30 }, '2026-10-14')).toEqual(['A', 'B', 'C', 'D']);
});

test('created time takes the same relative conditions', async () => {
  const { owner, databaseId, title } = await seeded();
  // These requests name no time zone, so the server reads created times as UTC days, and today is the UTC
  // day too. The viewer's local day was a day behind every evening west of UTC.
  const today = new Date().toISOString().slice(0, 10);
  expect(await owner.query(api.databases.view, { databaseId, request: { today } })).toMatchObject({ total: 5 });
  // Rows were written just now, so every one falls within the past year and none is after today.
  const within = await owner.query(api.databases.view, {
    databaseId,
    request: { today, filters: { propertyId: 'created', op: 'within_past', value: 3650 } },
  });
  expect(within.total).toBe(5);
  expect(await title({ propertyId: 'created', op: 'after_today' }, today)).toEqual([]);
});

test('new conditions save in a view and load back, while earlier filters keep their meaning', async () => {
  const { owner, databaseId, title } = await seeded();
  const filters: Filter = {
    op: 'and',
    filters: [
      { propertyId: 'status', op: 'none_of', value: ['done'] },
      {
        op: 'or',
        filters: [
          { propertyId: 'due', op: 'within_past', value: 14 },
          { propertyId: 'due', op: 'empty' },
        ],
      },
    ],
  };
  await owner.mutation(api.databases.saveView, {
    databaseId,
    name: 'Open this fortnight',
    type: 'table',
    config: { filters },
  });
  const views = await owner.query(api.databases.open, { databaseId });
  const saved = views.views.find((view) => view.name === 'Open this fortnight');
  expect(saved?.config.filters).toEqual(filters);
  expect(await title(filters)).toEqual(['A', 'B']);
  // An earlier condition still works on its own.
  expect(await title({ propertyId: 'status', op: 'equals', value: 'done' })).toEqual(['C', 'E']);
  expect(await title({ propertyId: 'amount', op: 'gte', value: 3 })).toEqual(['C', 'D', 'E']);
});

test('invalid choice and relative conditions are refused', async () => {
  const { owner, databaseId } = await seeded();
  const refused = (filters: Filter, extra: Partial<ViewRequest> = {}) =>
    owner.query(api.databases.view, { databaseId, request: { filters, today: TODAY, ...extra } });
  await expect(refused({ propertyId: 'amount', op: 'any_of', value: ['1'] })).rejects.toThrow();
  await expect(refused({ propertyId: 'status', op: 'any_of', value: [] })).rejects.toThrow();
  await expect(refused({ propertyId: 'status', op: 'none_of', value: 'new' })).rejects.toThrow();
  await expect(refused({ propertyId: 'title', op: 'within_past', value: 7 })).rejects.toThrow();
  await expect(refused({ propertyId: 'due', op: 'within_past', value: 0 })).rejects.toThrow();
  await expect(refused({ propertyId: 'due', op: 'within_next', value: 3651 })).rejects.toThrow();
  await expect(refused({ propertyId: 'due', op: 'within_next', value: '7' as unknown as number })).rejects.toThrow();
  await expect(refused({ propertyId: 'due', op: 'within_next', value: 1.5 })).rejects.toThrow();
  await expect(owner.query(api.databases.view, { databaseId, request: { today: '11/10/2026' } })).rejects.toThrow();
  await expect(owner.query(api.databases.view, { databaseId, request: { today: '2026-99-99' } })).rejects.toThrow('Invalid day');
});

test('explicit datetimes compare by instant, and dates and floating times follow UTC', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Instants',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'when', name: 'When', type: 'date' },
    ],
  });
  await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      // 03:30Z. As text this sorts after 04:00Z, which is the bug.
      { title: 'Offset', when: { start: '2026-10-10T09:00:00+05:30' } },
      { title: 'Zulu', when: { start: '2026-10-10T04:00:00Z' } },
      // 04:00Z, the same instant as Zulu written with another offset.
      { title: 'Same', when: { start: '2026-10-10T10:00:00+06:00' } },
      // A date is the start of that day in UTC.
      { title: 'Day', when: { start: '2026-10-10' } },
      // A floating datetime is UTC.
      { title: 'Floating', when: { start: '2026-10-10T02:00' } },
    ],
  });
  const view = (request: ViewRequest) =>
    owner.query(api.databases.view, { databaseId, request: { today: TODAY, ...request } });
  const titles = async (request: ViewRequest) => (await view(request)).rows.map((row) => row.values.title as string);
  const asc = [{ propertyId: 'when', direction: 'asc' as const }];

  const sorted = await titles({ sorts: asc });
  expect(sorted.slice(0, 3)).toEqual(['Day', 'Floating', 'Offset']);
  expect(sorted.slice(3).sort()).toEqual(['Same', 'Zulu']);
  expect((await titles({ sorts: [{ propertyId: 'when', direction: 'desc' }] })).slice(2)).toEqual([
    'Offset',
    'Floating',
    'Day',
  ]);

  const filtered = (filters: Filter) => titles({ sorts: asc, filters }).then((rows) => rows.sort());
  expect(await filtered({ propertyId: 'when', op: 'gt', value: { start: '2026-10-10T03:45:00Z' } })).toEqual([
    'Same',
    'Zulu',
  ]);
  expect(await filtered({ propertyId: 'when', op: 'equals', value: { start: '2026-10-10T04:00:00Z' } })).toEqual([
    'Same',
    'Zulu',
  ]);
  expect(await filtered({ propertyId: 'when', op: 'lt', value: { start: '2026-10-10T02:30:00Z' } })).toEqual([
    'Day',
    'Floating',
  ]);
  // A day matches every value that falls on it (UTC here, as the request names no time zone).
  expect(await filtered({ propertyId: 'when', op: 'equals', value: { start: '2026-10-10' } })).toEqual([
    'Day',
    'Floating',
    'Offset',
    'Same',
    'Zulu',
  ]);
  expect(await filtered({ propertyId: 'when', op: 'equals', value: { start: '2026-10-10T02:00:00Z' } })).toEqual([
    'Floating',
  ]);

  // Keyset pages over the instant order visit every row exactly once.
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await view({ sorts: asc, limit: 2, cursor });
    seen.push(...page.rows.map((row) => row.values.title as string));
    cursor = page.cursor;
  } while (cursor);
  expect(seen.slice(0, 3)).toEqual(['Day', 'Floating', 'Offset']);
  expect(new Set(seen).size).toBe(5);
  expect(seen).toHaveLength(5);
});
