import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import { nestedRows } from '../shared/databaseHierarchy';
import { compareKeys, rowKeys, type ViewRequest, type ViewResult } from '../shared/databases';

async function nestedFixture() {
  const t = setup();
  const owner = await signIn(t, 'Combined');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Combined' });
  const target = await owner.mutation(api.databases.create, { workspaceId, name: 'Inputs' });
  const inputs = await owner.mutation(api.databases.rowsAdd, {
    databaseId: target,
    rows: [{ title: 'First' }, { title: 'Second' }],
  });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Computed hierarchy',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'amount', name: 'Amount', type: 'number' },
      { id: 'when', name: 'When', type: 'date' },
      { id: 'end', name: 'End', type: 'date' },
      { id: 'rel', name: 'Inputs', type: 'relation', settings: { relation: { databaseId: target } } },
      {
        id: 'score',
        name: 'Score',
        type: 'formula',
        settings: { formula: { expression: 'prop("Amount")', resultType: 'number' } },
      },
      {
        id: 'label',
        name: 'Label',
        type: 'formula',
        settings: { formula: { expression: 'prop("Name")', resultType: 'text' } },
      },
      {
        id: 'date',
        name: 'Computed date',
        type: 'formula',
        settings: { formula: { expression: 'prop("When")', resultType: 'date' } },
      },
      {
        id: 'checked',
        name: 'Checked',
        type: 'formula',
        settings: { formula: { expression: 'prop("Amount") > 5', resultType: 'checkbox' } },
      },
      { id: 'count', name: 'Count', type: 'rollup', settings: { rollup: { relationId: 'rel', operation: 'count' } } },
    ],
  });
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      {
        title: 'éclair',
        amount: 2,
        when: { start: '2026-10-02', end: '2026-10-31' },
        end: { start: '2026-11-05' },
        rel: inputs.ids,
      },
      { title: 'Zebra', amount: 10, when: { start: '2026-10-10' }, end: { start: '2026-11-02' }, rel: [inputs.ids[0]] },
      { title: 'Alpha', amount: 10, when: { start: '2026-10-01' }, rel: inputs.ids },
      { title: 'Missing', rel: [inputs.ids[0]] },
      { title: 'Child high', amount: 999, when: { start: '2026-12-01' }, rel: [inputs.ids[0]] },
      {
        title: 'Child low',
        amount: -1,
        when: { start: '2026-01-01', end: '2026-10-05' },
        end: { start: '2026-11-01' },
        rel: inputs.ids,
      },
    ],
  });
  await owner.mutation(api.databases.rowsUpdate, {
    databaseId,
    edits: ids.slice(0, 4).map((rowId, i) => ({ rowId, values: {}, order: [2, 10, 1, -2][i] })),
  });
  await owner.mutation(api.databaseSubitems.setParent, { databaseId, rowId: ids[4], parentId: ids[0] });
  await owner.mutation(api.databaseSubitems.setParent, { databaseId, rowId: ids[5], parentId: ids[1] });
  await owner.mutation(api.databases.saveView, {
    databaseId,
    name: 'Stored computed keys',
    type: 'table',
    config: {
      sorts: ['score', 'label', 'date', 'checked', 'count'].map((propertyId) => ({ propertyId, direction: 'asc' })),
    },
  });
  const rows = (await owner.query(api.databases.view, { databaseId, request: {} })).rows;
  const byId = new Map(rows.map((row) => [row._id, row]));
  return { owner, databaseId, inputs, rows, byId };
}

// Check each sort separately. Each walks every cursor in both directions and both date ranges.
test.each(['score', 'label', 'date', 'checked', 'count', 'rel'])(
  'nested keyset pages combine the %s root sort, relation filters and numeric hierarchy paths',
  async (propertyId) => {
    const { owner, databaseId, inputs, rows, byId } = await nestedFixture();
    for (const direction of ['asc', 'desc'] as const) {
      const request: ViewRequest = {
        nested: true,
        sorts: [
          { propertyId, direction },
          { propertyId: 'rel', direction: 'asc' },
        ],
        filters: { propertyId: 'rel', op: 'contains', value: inputs.ids[0] },
        groupBy: 'rel',
        totals: { score: 'sum' },
        limit: 1,
      };
      const rootKeys = (row: (typeof rows)[number]) => {
        const root = row.ancestors?.length ? byId.get(row.ancestors[0])! : row;
        return rowKeys({ ...row, values: root.values }, request);
      };
      const expected = [...rows].sort((a, b) => compareKeys(rootKeys(a), rootKeys(b), request)).map((r) => r._id);
      const actual: string[] = [];
      let cursor: string | null = null;
      do {
        const page: ViewResult = await owner.query(api.databases.view, { databaseId, request: { ...request, cursor } });
        expect(page.total).toBe(6);
        expect(page.aggregates.score).toBe(1020);
        actual.push(...page.rows.filter((r) => !r.contextOnly).map((r) => r._id));
        cursor = page.cursor;
        expect(actual.length).toBeLessThanOrEqual(6);
      } while (cursor);
      expect(actual).toEqual(expected);
      // Calendar ranges and timeline two-date ranges must paginate in the same root/hierarchy order.
      for (const dateRange of [
        { propertyId: 'when', start: '2026-10-01', end: '2026-10-31' },
        { propertyId: 'when', endPropertyId: 'end', start: '2026-11-01', end: '2026-11-30' },
      ]) {
        const ranged: ViewRequest = {
          ...request,
          dateRange,
          filters: { op: 'and', filters: [request.filters!, { propertyId: 'score', op: 'gte', value: -2 }] },
        };
        const matches = rows.filter((row) => {
          const start = row.values.when as { start: string; end?: string } | undefined;
          const end = dateRange.endPropertyId ? (row.values.end as { start: string } | undefined)?.start : start?.end;
          return (
            !!start &&
            start.start <= dateRange.end &&
            (end ?? start.start) >= dateRange.start &&
            Number(row.values.score) >= -2
          );
        });
        const expected = matches.sort((a, b) => compareKeys(rootKeys(a), rootKeys(b), ranged)).map((row) => row._id);
        const actual: string[] = [];
        let cursor: string | null = null;
        do {
          const page: ViewResult = await owner.query(api.databases.view, {
            databaseId,
            request: { ...ranged, cursor },
          });
          expect(page.total).toBe(matches.length);
          expect(page.aggregates.score).toBe(matches.reduce((sum, row) => sum + Number(row.values.score), 0));
          actual.push(...page.rows.filter((row) => !row.contextOnly).map((row) => row._id));
          cursor = page.cursor;
          expect(actual.length).toBeLessThanOrEqual(matches.length);
        } while (cursor);
        expect(actual).toEqual(expected);
      }
    }
  },
);

test('nested matching rows retain dimmed parents, collapse, move and archive with explicit choices', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Nested',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'edited', name: 'Edited', type: 'edited_time' },
      { id: 'editor', name: 'Editor', type: 'edited_by' },
    ],
  });
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Parent' }, { title: 'Child' }, { title: 'Other' }],
  });
  await owner.mutation(api.databaseSubitems.setParent, { databaseId, rowId: ids[1], parentId: ids[0] });
  const child = (await owner.query(api.databases.row, { databaseId, rowId: ids[1] }))!;
  expect(child.values.edited).toBe(child.editedAt);
  expect(child.values.editor).toBe(child.editedBy);
  const page = await owner.query(api.databases.view, {
    databaseId,
    request: { nested: true, search: 'Child', limit: 1 },
  });
  expect(page.total).toBe(1);
  expect(page.rows.find((r: any) => r._id === ids[0])!.contextOnly).toBe(true);
  expect(nestedRows(page.rows, new Set()).map((r) => r._id)).toEqual([ids[0], ids[1]]);
  expect(nestedRows(page.rows, new Set([ids[0]])).map((r) => r._id)).toEqual([ids[0]]);
  await owner.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId: ids[0], values: {}, order: 9000 }] });
  expect((await owner.query(api.databases.row, { databaseId, rowId: ids[1] }))!.hierarchyOrder).toEqual([9000, 2048]);
  const all = await owner.query(api.databases.view, { databaseId, request: { nested: true, limit: 1 } });
  expect(all.rows[0]._id).toBe(ids[2]);
  const ordered = await owner.query(api.databases.view, { databaseId, request: { nested: true } });
  expect(
    [...ordered.rows]
      .sort((a, b) => compareKeys(rowKeys(a, { nested: true }), rowKeys(b, { nested: true }), { nested: true }))
      .map((r) => r._id),
  ).toEqual(ordered.rows.map((r) => r._id));
  expect(
    (await owner.query(api.databases.view, { databaseId, request: { nested: true, cursor: all.cursor, limit: 1 } }))
      .rows[0]._id,
  ).toBe(ids[0]);
  await expect(
    owner.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId: ids[0], values: {}, archived: true }] }),
  ).rejects.toThrow(/Choose/);
  const archive = await owner.mutation(api.databases.rowsUpdate, {
    databaseId,
    edits: [{ rowId: ids[0], values: {}, archived: true, archiveChildren: false }],
  });
  expect((await owner.query(api.databases.row, { databaseId, rowId: ids[1] }))!.parentId).toBeUndefined();
  await owner.mutation(api.databases.undo, { databaseId, batchId: archive.batchId, undoId: 'undo-archive' });
  expect((await owner.query(api.databases.row, { databaseId, rowId: ids[1] }))!.parentId).toBe(ids[0]);
  await owner.mutation(api.databases.rowsUpdate, {
    databaseId,
    edits: [{ rowId: ids[0], values: {}, archived: true, archiveChildren: true }],
  });
  expect((await owner.query(api.databases.get, { databaseId })).database.rowCount).toBe(1);
});
test('sub-items enforce depth, cycles, database membership and permissions atomically', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const stranger = await signIn(t, 'Stranger');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Nested' });
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: Array.from({ length: 6 }, (_, i) => ({ title: `Row ${i}` })),
  });
  for (let i = 1; i < 5; i++)
    await owner.mutation(api.databaseSubitems.setParent, { databaseId, rowId: ids[i], parentId: ids[i - 1] });
  await expect(
    owner.mutation(api.databaseSubitems.setParent, { databaseId, rowId: ids[5], parentId: ids[4] }),
  ).rejects.toThrow(/five/);
  await expect(
    owner.mutation(api.databaseSubitems.setParent, { databaseId, rowId: ids[0], parentId: ids[4] }),
  ).rejects.toThrow(/ancestor/);
  await expect(owner.mutation(api.databaseSubitems.add, { databaseId, rowId: ids[4] })).rejects.toThrow(/five/);
  expect((await owner.query(api.databases.get, { databaseId })).database.rowCount).toBe(6);
  await expect(stranger.mutation(api.databaseSubitems.add, { databaseId, rowId: ids[0] })).rejects.toThrow();
  await expect(
    stranger.mutation(api.databaseSubitems.setParent, { databaseId, rowId: ids[1], parentId: null }),
  ).rejects.toThrow();
  const other = await owner.mutation(api.databases.create, { workspaceId, name: 'Other' });
  await expect(
    owner.mutation(api.databaseSubitems.setParent, { databaseId: other, rowId: ids[1], parentId: null }),
  ).rejects.toThrow();
});
test('sub-item writes reject a viewer, including archive decisions', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const viewer = await signIn(t, 'Viewer');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  await t.run(async (ctx) => {
    const user = await ctx.db
      .query('users')
      .withIndex('by_tokenIdentifier', (q) => q.eq('tokenIdentifier', 'test|Viewer'))
      .unique();
    const memberId = await ctx.db.insert('members', {
      workspaceId,
      userId: user!._id,
      name: 'Viewer',
      kind: 'human',
      role: 'member',
    });
    await ctx.db.insert('grants', {
      workspaceId,
      memberId,
      perms: { docs: 'view', chat: 'none', issues: 'none', boards: 'none', agents: 'none' },
    });
  });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Nested' });
  const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{}] });
  await expect(viewer.mutation(api.databaseSubitems.add, { databaseId, rowId: ids[0] })).rejects.toThrow();
  await expect(
    viewer.mutation(api.databaseSubitems.setParent, { databaseId, rowId: ids[0], parentId: null }),
  ).rejects.toThrow();
  await expect(
    viewer.mutation(api.databases.rowsUpdate, {
      databaseId,
      edits: [{ rowId: ids[0], values: {}, archived: true, archiveChildren: true }],
    }),
  ).rejects.toThrow();
});
test('undoing a parent creation keeps children created later visible', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Nested' });
  const parent = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Parent' }] });
  const child = await owner.mutation(api.databaseSubitems.add, { databaseId, rowId: parent.ids[0] });
  await owner.mutation(api.databases.undo, { databaseId, batchId: parent.batchId, undoId: 'undo-created-parent' });
  const page = await owner.query(api.databases.view, { databaseId, request: { nested: true } });
  expect(page.rows.map((r: any) => r._id)).toEqual(child.ids);
  expect(page.rows[0].parentId).toBeUndefined();
  expect(page.total).toBe(1);
});
test('reparenting refreshes stored formulas that read edited time', async () => {
  const t = setup();
  const owner = await signIn(t, 'Reparent');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Reparent' });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Tasks',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'edited', name: 'Edited', type: 'edited_time' },
      {
        id: 'stamp',
        name: 'Stamp',
        type: 'formula',
        settings: { formula: { expression: 'prop("Edited") / 1000', resultType: 'number' } },
      },
    ],
  });
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Parent' }, { title: 'Child' }],
  });
  const viewId = (await owner.query(api.databases.get, { databaseId })).views[0]._id;
  await owner.mutation(api.databases.saveView, {
    databaseId,
    viewId,
    name: 'Table',
    type: 'table',
    config: { sorts: [{ propertyId: 'stamp', direction: 'asc' }] },
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await owner.mutation(api.databaseSubitems.setParent, { databaseId, rowId: ids[1], parentId: ids[0] });
  const row = await owner.query(api.databases.row, { databaseId, rowId: ids[1] });
  expect(row!.values.stamp).toBe(Number(row!.values.edited) / 1000);
  const filtered = await owner.query(api.databases.view, {
    databaseId,
    request: { filters: { propertyId: 'stamp', op: 'equals', value: row!.values.stamp } },
  });
  expect(filtered.rows.map((r: { _id: string }) => r._id)).toEqual([ids[1]]);
});
test('a flat view returns only the matching rows, not ancestors kept for context', async () => {
  const t = setup();
  const owner = await signIn(t, 'Flat');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Flat' });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Work',
    properties: [{ id: 'title', name: 'Name', type: 'title' }],
  });
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Project' }, { title: 'Child one' }, { title: 'Child two' }],
  });
  await owner.mutation(api.databaseSubitems.setParent, { databaseId, rowId: ids[1], parentId: ids[0] });
  await owner.mutation(api.databaseSubitems.setParent, { databaseId, rowId: ids[2], parentId: ids[0] });
  const filters = { propertyId: 'title', op: 'contains', value: 'Child' } as const;
  const nested = await owner.query(api.databases.view, { databaseId, request: { filters, nested: true } });
  expect(nested.rows.some((r: { contextOnly?: boolean }) => r.contextOnly)).toBe(true);
  const flat = await owner.query(api.databases.view, { databaseId, request: { filters, nested: false } });
  expect(flat.rows.map((r: { _id: string }) => r._id)).toEqual([ids[1], ids[2]]);
  expect(flat.rows.some((r: { contextOnly?: boolean }) => r.contextOnly)).toBe(false);
});
