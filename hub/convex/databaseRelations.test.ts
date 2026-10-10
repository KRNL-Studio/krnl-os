import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';

async function fixture(self = false) {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Relations' });
  const a = await owner.mutation(api.databases.create, { workspaceId, name: 'Leads' });
  const b = self ? a : await owner.mutation(api.databases.create, { workspaceId, name: 'Companies' });
  const targets = await owner.mutation(api.databases.rowsAdd, {
    databaseId: b,
    rows: [{ title: 'Acme' }, { title: 'Bee' }],
  });
  await owner.mutation(api.databases.properties, {
    databaseId: a,
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'company', name: 'Company', type: 'relation', settings: { relation: { databaseId: b } } },
    ],
  });
  const db = (await owner.query(api.databases.get, { databaseId: a })).database;
  const paired = db.properties.find((p: any) => p.id === 'company')!.settings!.relation.pairedPropertyId;
  return { t, owner, workspaceId, a, b, targets: targets.ids, paired };
}
test('deleting a two-way relation also cleans the other database views that used its reciprocal property', async () => {
  const { owner, a, b, paired } = await fixture();
  const first = (await owner.query(api.databases.get, { databaseId: b })).views[0];
  await owner.mutation(api.databases.saveView, {
    databaseId: b,
    viewId: first._id,
    name: 'Table',
    type: 'table',
    config: { sorts: [{ propertyId: paired, direction: 'asc' }] },
  });
  await owner.mutation(api.databases.properties, {
    databaseId: a,
    properties: [{ id: 'title', name: 'Name', type: 'title' }],
  });
  const opened = await owner.query(api.databases.open, { databaseId: b });
  expect(opened.database.properties.some((p: { id: string }) => p.id === paired)).toBe(false);
  expect(opened.views[0].config.sorts ?? []).toEqual([]);
});
test('relation equality filters accept titles and match the same rows as their row IDs', async () => {
  const { owner, a, targets } = await fixture();
  await owner.mutation(api.databases.rowsAdd, { databaseId: a, rows: [{ title: 'Lead', company: ['Acme'] }] });
  await owner.mutation(api.databases.rowsAdd, { databaseId: a, rows: [{ title: 'Unassigned' }] });
  const titles = async (op: 'equals' | 'not_equals', value: unknown) =>
    (
      await owner.query(api.databases.view, {
        databaseId: a,
        request: { filters: { propertyId: 'company', op, value } },
      })
    ).rows.map((r: { values: { title: string } }) => r.values.title);
  expect(await titles('equals', ['Acme'])).toEqual(['Lead']);
  expect(await titles('equals', [targets[0]])).toEqual(['Lead']);
  expect(await titles('not_equals', ['Acme'])).toEqual(['Unassigned']);
});
test('reciprocal relations resolve titles, update either side, filter, archive and undo', async () => {
  const { owner, a, b, targets, paired } = await fixture();
  const source = await owner.mutation(api.databases.rowsAdd, {
    databaseId: a,
    rows: [{ title: 'Lead', company: ['Acme'] }],
  });
  const rowId = source.ids[0];
  expect((await owner.query(api.databases.row, { databaseId: b, rowId: targets[0] }))!.values[paired]).toEqual([rowId]);
  expect((await owner.query(api.databases.row, { databaseId: a, rowId }))!.relations!.company.rows[0].title).toBe(
    'Acme',
  );
  expect(
    (
      await owner.query(api.databases.view, {
        databaseId: a,
        request: { filters: { propertyId: 'company', op: 'contains', value: targets[0] } },
      })
    ).total,
  ).toBe(1);
  const edit = await owner.mutation(api.databases.rowsUpdate, {
    databaseId: b,
    edits: [{ rowId: targets[1], values: { [paired]: [rowId] } }],
  });
  expect((await owner.query(api.databases.row, { databaseId: a, rowId }))!.values.company).toEqual(targets);
  await owner.mutation(api.databases.undo, { databaseId: b, batchId: edit.batchId, undoId: 'undo-edit' });
  expect((await owner.query(api.databases.row, { databaseId: a, rowId }))!.values.company).toEqual([targets[0]]);
  const archive = await owner.mutation(api.databases.rowsUpdate, {
    databaseId: b,
    edits: [{ rowId: targets[0], values: {}, archived: true }],
  });
  expect((await owner.query(api.databases.row, { databaseId: a, rowId }))!.values.company).toEqual([]);
  await owner.mutation(api.databases.undo, { databaseId: b, batchId: archive.batchId, undoId: 'undo-archive' });
  expect((await owner.query(api.databases.row, { databaseId: a, rowId }))!.values.company).toEqual([targets[0]]);
});
test('self relations and undo of creation keep both sides in step', async () => {
  const { owner, a, targets, paired } = await fixture(true);
  const source = await owner.mutation(api.databases.rowsAdd, {
    databaseId: a,
    rows: [{ title: 'Self', company: [targets[0]] }],
  });
  expect((await owner.query(api.databases.row, { databaseId: a, rowId: targets[0] }))!.values[paired]).toEqual(
    source.ids,
  );
  await owner.mutation(api.databases.undo, { databaseId: a, batchId: source.batchId, undoId: 'undo-created' });
  expect((await owner.query(api.databases.row, { databaseId: a, rowId: targets[0] }))!.values[paired]).toEqual([]);
});
test('revoked target access shows a count, picker fails closed, and foreign ids roll back', async () => {
  const { t, owner, workspaceId, a, b, targets } = await fixture();
  const source = await owner.mutation(api.databases.rowsAdd, {
    databaseId: a,
    rows: [{ title: 'Lead', company: targets }],
  });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId });
  const guest = await signIn(t, 'Guest');
  await guest.mutation(api.rooms.enter, { code: display });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Private' });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Hidden' });
  await owner.mutation(api.folders.setAccess, { folderId, members: [] });
  await t.run(async (ctx) => {
    await ctx.db.patch('databases', b, { projectId, folderId });
  });
  const row = await guest.query(api.databases.row, { databaseId: a, rowId: source.ids[0] });
  expect(row!.relations!.company).toEqual({ rows: [], hidden: 2, available: false });
  await expect(guest.query(api.databaseRelations.pick, { databaseId: b })).rejects.toThrow();
  await expect(
    owner.mutation(api.databases.rowsAdd, { databaseId: a, rows: [{ title: 'Invalid', company: [source.ids[0]] }] }),
  ).rejects.toThrow();
});

test('one-way incoming links clean and restore across databases, and Phase 1 history remains undoable', async () => {
  const { t, owner, a, b, targets } = await fixture();
  const properties = (await owner.query(api.databases.get, { databaseId: a })).database.properties;
  await owner.mutation(api.databases.properties, {
    databaseId: a,
    properties: [
      ...properties,
      { id: 'oneway', name: 'One way', type: 'relation', settings: { relation: { databaseId: b, twoWay: false } } },
    ],
  });
  const source = await owner.mutation(api.databases.rowsAdd, {
    databaseId: a,
    rows: [{ title: 'One way source', oneway: [targets[0]] }],
  });
  const archive = await owner.mutation(api.databases.rowsUpdate, {
    databaseId: b,
    edits: [{ rowId: targets[0], values: {}, archived: true }],
  });
  expect((await owner.query(api.databases.row, { databaseId: a, rowId: source.ids[0] }))!.values.oneway).toEqual([]);
  await owner.mutation(api.databases.undo, { databaseId: b, batchId: archive.batchId, undoId: 'restore-oneway' });
  expect((await owner.query(api.databases.row, { databaseId: a, rowId: source.ids[0] }))!.values.oneway).toEqual([
    targets[0],
  ]);
  const restoredHistory = await owner.query(api.databases.history, { databaseId: a, rowId: source.ids[0] });
  expect(restoredHistory.page.find((change: any) => change.batchId === 'restore-oneway')!.databaseId).toBe(a);
  const edit = await owner.mutation(api.databases.rowsUpdate, {
    databaseId: a,
    edits: [{ rowId: source.ids[0], values: { title: 'Changed' } }],
  });
  await t.run(async (ctx) => {
    const changes = await ctx.db
      .query('databaseChanges')
      .withIndex('by_databaseId_and_batchId', (q) => q.eq('databaseId', a).eq('batchId', edit.batchId))
      .take(100);
    for (const change of changes) await ctx.db.patch('databaseChanges', change._id, { undoDatabaseId: undefined });
  });
  await owner.mutation(api.databases.undo, { databaseId: a, batchId: edit.batchId, undoId: 'legacy-undo' });
  expect((await owner.query(api.databases.row, { databaseId: a, rowId: source.ids[0] }))!.values.title).toBe(
    'One way source',
  );
});
