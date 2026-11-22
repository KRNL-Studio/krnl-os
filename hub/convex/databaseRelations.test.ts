import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import { databaseAction } from './databaseAgent';
import { authorizedDepsOf, pathOf, runQuery, topicFor, writesOf } from '../server/engine/runtime';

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
  const paired = db.properties.find((p) => p.id === 'company')!.settings!.relation!.pairedPropertyId!;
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
    ).rows.map((r) => r.values.title);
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
test('revoked target access shows only a generic relation and count, with no row IDs', async () => {
  const { t, owner, workspaceId, a, b, paired, targets } = await fixture();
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
  expect(row!.values.company).toBeUndefined();
  const guestView = await guest.query(api.databases.view, { databaseId: a, request: { sorts: [{ propertyId: 'company', direction: 'asc' }] } });
  expect(guestView.rows[0].relations!.company).toEqual(row!.relations!.company);
  for (const id of targets) expect(JSON.stringify(guestView)).not.toContain(id);
  const history = await guest.query(api.databases.history, { databaseId: a, rowId: source.ids[0] });
  for (const id of targets) expect(JSON.stringify(history)).not.toContain(id);
  const archive = await guest.query(api.databaseExport.archivePage, { databaseId: a });
  for (const id of targets) expect(JSON.stringify(archive)).not.toContain(id);
  const schema = await guest.query(api.databases.get, { databaseId: a });
  expect(schema.database.properties.find((p) => p.id === 'company')!.name).toBe('Restricted relation');
  const own = await owner.query(api.databases.row, { databaseId: a, rowId: source.ids[0] });
  expect(own!.values.company).toEqual(targets);
  expect(own!.relations!.company.rows.map((r) => r.id)).toEqual(targets);
  await expect(guest.query(api.databaseRelations.pick, { databaseId: b })).rejects.toThrow();
  await expect(
    owner.mutation(api.databases.rowsAdd, { databaseId: a, rows: [{ title: 'Invalid', company: [source.ids[0]] }] }),
  ).rejects.toThrow();
  await t.run(async (ctx) => {
    await ctx.db.patch('databases', b, { projectId: undefined, folderId: undefined });
    await ctx.db.patch('databases', a, { projectId, folderId });
  });
  const reciprocal = await guest.query(api.databases.get, { databaseId: b });
  expect(reciprocal.database.properties.find((p) => p.id === paired)!.name).toBe('Restricted relation');
  const pairedRow = (await guest.query(api.databases.row, { databaseId: b, rowId: targets[0] }))!;
  expect(pairedRow.relations![paired]).toEqual({ rows: [], hidden: 1, available: false });
  expect(JSON.stringify(pairedRow)).not.toContain(source.ids[0]);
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

async function privateRelation() {
  const world = await fixture();
  const { t, owner, workspaceId, a, b, targets } = world;
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId });
  const guest = await signIn(t, 'Guest');
  await guest.mutation(api.rooms.enter, { code: display });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Private' });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Hidden' });
  await t.run((ctx) => ctx.db.patch('databases', b, { projectId, folderId }));
  const { ids: [rowId] } = await owner.mutation(api.databases.rowsAdd, {
    databaseId: a, rows: [{ title: 'Lead', company: [targets[0]] }],
  });
  const restrict = () => owner.mutation(api.folders.setAccess, { folderId, members: [] });
  return { ...world, guest, rowId, restrict };
}

test('open, linked open and the picker project saved relation filters without changing them', async () => {
  const { owner, guest, workspaceId, a, b, targets, rowId, restrict } = await privateRelation();
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Linked' });
  const viewId = (await owner.query(api.databases.get, { databaseId: a })).views[0]._id;
  const config = { filters: { propertyId: 'company', op: 'contains', value: targets[0] } };
  await owner.mutation(api.databases.saveView, { databaseId: a, viewId, name: 'Table', type: 'table', config });
  await restrict();
  const opened = await guest.query(api.databases.open, { databaseId: a });
  const linked = await guest.query(api.databaseLinked.open, { docId, databaseId: a, viewId, config });
  const picker = await guest.query(api.databaseLinked.picker, { workspaceId });
  for (const result of [opened, linked, picker.find((entry) => entry.database._id === a)]) {
    const json = JSON.stringify(result);
    for (const secret of [b, targets[0], 'Company']) expect(json).not.toContain(secret);
    expect(result.database.properties[1].name).toBe('Restricted relation');
  }
  expect(opened.initial.rows.map((row: { _id: string }) => row._id)).toEqual([rowId]);
  expect(linked.initial.rows.map((row: { _id: string }) => row._id)).toEqual([rowId]);
  expect((await owner.query(api.databases.open, { databaseId: a })).views[0].config.filters).toEqual(config.filters);
});

test('computed dependencies cannot disclose a private relation through row values or expressions', async () => {
  const { owner, guest, workspaceId, a, targets, rowId, restrict } = await privateRelation();
  const { database } = await owner.query(api.databases.get, { databaseId: a });
  await owner.mutation(api.databases.properties, {
    databaseId: a, properties: [...database.properties, {
      id: 'formatted', name: 'Formatted', type: 'formula',
      settings: { formula: { expression: 'format(prop("Company"))', resultType: 'text' } },
    }],
  });
  expect((await owner.query(api.databases.row, { databaseId: a, rowId }))!.values.formatted).toContain(targets[0]);
  await restrict();
  const request = {};
  const row = await guest.query(api.databases.row, { databaseId: a, rowId });
  const view = await guest.query(api.databases.view, { databaseId: a, request });
  const changed = await guest.query(api.databases.changedRows, { databaseId: a, rowIds: [rowId], request });
  for (const result of [row!, view.rows[0], changed.rows[0]]) {
    expect(result.values.company).toBeUndefined();
    expect(result.values.formatted).toBeNull();
    expect(JSON.stringify(result)).not.toContain(targets[0]);
  }
  const schema = await guest.query(api.databases.get, { databaseId: a });
  const archive = await guest.query(api.databaseExport.archivePage, { databaseId: a });
  for (const result of [schema, archive]) expect(JSON.stringify(result)).not.toContain('Company');
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Linked' });
  await expect(guest.query(api.databaseLinked.open, {
    docId, databaseId: a, viewId: schema.views[0]._id,
    config: { sorts: [{ propertyId: 'formatted', direction: 'asc' }] },
  })).rejects.toThrow('Computed filter uses a restricted database');
});

test('realtime recovers on access changes and sends no row IDs on topics a revoked reader still has', async () => {
  const { t, owner, guest, workspaceId, a, b, targets, rowId, restrict } = await privateRelation();
  const deps = () => guest.withEngine(async (root) => {
    await runQuery(root, pathOf(api.databases.row), { databaseId: a, rowId });
    return await authorizedDepsOf(root);
  });
  const [targetTopic, workspaceTopic] = await t.withEngine(() => [
    topicFor(`id:${b}`, `w${workspaceId}`),
    topicFor(`ws:${workspaceId}`, `w${workspaceId}`),
  ]);
  const old = await deps();
  expect(old.some((d) => d.topic === targetTopic)).toBe(true);
  await restrict();
  const current = await deps();
  expect(current.some((d) => d.topic === targetTopic)).toBe(false);
  expect(current.some((d) => d.topic === workspaceTopic && d.tables.includes('databaseAccess'))).toBe(true);
  t.notices.length = 0;
  await owner.mutation(api.databases.rowsUpdate, { databaseId: b, edits: [{ rowId: targets[0], values: { title: 'Changed' } }] });
  expect(t.notices.some((n) => n.topic === targetTopic && n.tables.includes('databaseRows'))).toBe(true);
  expect(JSON.stringify(t.notices)).not.toContain(targets[0]);
  const receipt = await t.withEngine((root) => {
    root.writes.set(`id:${b}`, new Set([`databaseRow:${targets[0]}`]));
    return writesOf(root);
  });
  expect(receipt).toEqual([{ topic: targetTopic, tables: ['databaseRows'] }]);
});

test('history checks removed relations using their original target and handles legacy records', async () => {
  const { t, owner, guest, a, targets, rowId, restrict } = await privateRelation();
  const { batchId } = await owner.mutation(api.databases.rowsUpdate, {
    databaseId: a, edits: [{ rowId, values: { company: targets } }],
  });
  await owner.mutation(api.databases.properties, { databaseId: a, properties: [{ id: 'title', name: 'Name', type: 'title' }] });
  await restrict();
  const history = async (caller: typeof owner) => (await caller.query(api.databases.history, { databaseId: a, rowId })).page.find((c: { batchId: string }) => c.batchId === batchId);
  expect((await history(owner))!.after).toEqual(targets);
  expect(await history(guest)).toMatchObject({ before: null, after: null });
  const id = (await history(owner))!._id;
  await t.run((ctx) => ctx.db.patch('databaseChanges', id, { relationDatabaseId: undefined }));
  expect((await history(owner))!.after).toEqual(targets);
  expect(await history(guest)).toMatchObject({ before: null, after: null });
  await t.run((ctx) => ctx.db.delete('databaseRows', targets[1]));
  expect(await history(owner)).toMatchObject({ before: null, after: null });
});

test('browser edits keep a restricted public form default and agent saves redact it', async () => {
  const { t, owner, guest, workspaceId, a, targets, restrict } = await privateRelation();
  const fields = [{ propertyId: 'title', label: 'Name', help: '', required: true }];
  const formId = await owner.mutation(api.databaseForms.save, {
    databaseId: a, name: 'Form', fields, defaults: { company: [targets[0]] }, thankYou: 'Thanks',
  });
  await owner.mutation(api.databaseForms.publish, { databaseId: a, formId, enabled: true });
  const token = (await owner.query(api.databaseForms.list, { databaseId: a }))[0].token;
  await restrict();
  const form = (await guest.query(api.databaseForms.list, { databaseId: a }))[0];
  expect(form.defaults).toEqual({});
  const result = await t.run(async (ctx) => {
    const member = (await ctx.db.query('members').withIndex('by_workspaceId_and_name', (q: any) => q.eq('workspaceId', workspaceId).eq('name', 'Guest')).unique())!;
    return databaseAction(ctx, member, 'db_form_save', { database: a, form: formId, name: 'Renamed' });
  });
  await guest.mutation(api.databaseForms.save, {
    databaseId: a, formId, name: 'Renamed', fields, defaults: form.defaults, thankYou: 'Updated',
  });
  expect.soft((await owner.query(api.databaseForms.list, { databaseId: a }))[0].defaults).toEqual({ company: [targets[0]] });
  const response = await t.withClient('192.0.2.1').fetch(`/api/forms/${token}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Submission' }),
  });
  expect(response.status).toBe(200);
  const rows = await owner.query(api.databases.view, { databaseId: a, request: {} });
  expect.soft(rows.rows.find((r) => r.values.title === 'Submission')!.values.company).toEqual([targets[0]]);
  expect((result as { defaults: unknown }).defaults).toEqual({});
});
