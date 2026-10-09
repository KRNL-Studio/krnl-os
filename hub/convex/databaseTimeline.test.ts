import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import { compileDatabaseView } from '../server/engine/databaseQuery';

test('optimized timeline queries keep date bounds, property IDs and filter values parameterized', () => {
  const compiled = compileDatabaseView(
    'timeline-database',
    [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'range_start', name: 'Start', type: 'date' },
      { id: 'range_end', name: 'End', type: 'date' },
    ],
    {
      dateRange: { propertyId: 'range_start', endPropertyId: 'range_end', start: '2026-10-01', end: '2026-10-31' },
      filters: { propertyId: 'title', op: 'equals', value: "O'Brien" },
      sorts: [{ propertyId: 'range_start', direction: 'asc' }],
      groupBy: 'range_end',
    },
    'test_fixture.documents',
  );
  for (const value of ['timeline-database', 'range_start', 'range_end', '2026-10-01', '2026-10-31', "O'Brien"]) {
    expect(compiled.text).not.toContain(value);
    expect(compiled.values.some((parameter) => String(parameter).includes(value))).toBe(true);
  }
});

test('timeline queries overlapping ranges and two dates with typed settings and guarded cursors', async () => {
  const t = setup();
  const owner = await signIn(t, 'Timeline');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Timeline' });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Projects',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'start', name: 'Start', type: 'date' },
      { id: 'end', name: 'End', type: 'date' },
    ],
  });
  await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      { title: 'Crossing', start: { start: '2026-09-20', end: '2026-10-20' }, end: { start: '2026-11-20' } },
      { title: 'Undated' },
      { title: 'Outside', start: { start: '2026-12-01' } },
    ],
  });
  const request = { dateRange: { propertyId: 'start', start: '2026-10-01', end: '2026-10-31' } };
  expect((await owner.query(api.databases.view, { databaseId, request })).rows.map((r: any) => r.values.title)).toEqual(
    ['Crossing'],
  );
  expect(
    (
      await owner.query(api.databases.view, {
        databaseId,
        request: { dateRange: { ...request.dateRange, endPropertyId: 'end', start: '2026-11-01', end: '2026-11-30' } },
      })
    ).rows,
  ).toHaveLength(1);
  const viewId = await owner.mutation(api.databases.saveView, {
    databaseId,
    name: 'Roadmap',
    type: 'timeline',
    config: {
      settings: { dateProperty: 'start', endDateProperty: 'end', timelineZoom: 'quarter', timelineTable: false },
    },
  });
  expect((await owner.query(api.databases.get, { databaseId })).views.some((v: any) => v._id === viewId)).toBe(true);
  for (const config of [
    { settings: { dateProperty: 'title' } },
    { settings: { timelineZoom: 'year' } },
    { settings: { dateProperty: 'start', endDateProperty: 'start' } },
  ])
    await expect(
      owner.mutation(api.databases.saveView, { databaseId, name: 'Invalid', type: 'timeline', config }),
    ).rejects.toThrow();
  await expect(
    owner.query(api.databases.view, {
      databaseId,
      request: { dateRange: { ...request.dateRange, endPropertyId: 'title' } },
    }),
  ).rejects.toThrow();
  const outsider = await signIn(t, 'Outside');
  await expect(outsider.query(api.databases.view, { databaseId, request })).rejects.toThrow();
});
