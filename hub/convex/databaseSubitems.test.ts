import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import { nestedRows } from '../shared/databaseHierarchy';
import { compareKeys, rowKeys } from '../shared/databases';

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
