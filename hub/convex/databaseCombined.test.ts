import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import { syncStoredComputed } from './lib/databaseComputed';

test('linked and personal nested pages hydrate relations/errors while local computed keys never change source settings', async () => {
  const t = setup();
  const owner = await signIn(t, 'Combined');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Combined' });
  const target = await owner.mutation(api.databases.create, { workspaceId, name: 'Targets' });
  const targets = await owner.mutation(api.databases.rowsAdd, { databaseId: target, rows: [{ title: 'Acme' }] });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Source',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'amount', name: 'Amount', type: 'number' },
      { id: 'rel', name: 'Company', type: 'relation', settings: { relation: { databaseId: target } } },
      {
        id: 'score',
        name: 'Score',
        type: 'formula',
        settings: { formula: { expression: 'prop("Amount") * 2', resultType: 'number' } },
      },
      {
        id: 'error',
        name: 'Error',
        type: 'formula',
        settings: { formula: { expression: '1 / 0', resultType: 'number' } },
      },
      { id: 'count', name: 'Count', type: 'rollup', settings: { rollup: { relationId: 'rel', operation: 'count' } } },
    ],
  });
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      { title: 'Parent', amount: 9 },
      { title: 'Child', amount: 2, rel: targets.ids },
    ],
  });
  await owner.mutation(api.databaseSubitems.setParent, { databaseId, rowId: ids[1], parentId: ids[0] });
  const source = (await owner.query(api.databases.get, { databaseId })).views[0];
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Dashboard' });
  await t.finishAllScheduledFunctions(() => {});
  const config = {
    sorts: [{ propertyId: 'score', direction: 'desc' }],
    filters: {
      op: 'and',
      filters: [
        { propertyId: 'score', op: 'gte', value: 4 },
        { propertyId: 'rel', op: 'contains', value: 'Acme' },
      ],
    },
  };
  const unopened = await owner.query(api.databaseLinked.open, { docId, databaseId, viewId: source._id, config });
  expect(unopened.status).toBe('ready');
  expect(unopened.initial).toBeUndefined();
  const before = await owner.action(internal.docsNode.readDocument, { docId });
  await owner.action(internal.docsNode.writeDocument, {
    docId,
    expectedRevision: before.revision,
    blocks: [{ type: 'databaseView', props: { databaseId, viewId: source._id, config: JSON.stringify(config) } }],
  });
  const check = async (viewId = source._id) => {
    const linked = await owner.query(api.databaseLinked.open, { docId, databaseId, viewId, config });
    expect(linked.request.nested).toBe(true);
    expect(linked.initial.rows.map((r: any) => r._id)).toEqual(ids);
    expect(linked.initial.rows[0].contextOnly).toBe(true);
    expect(linked.initial.rows[1].relations.rel.rows[0].title).toBe('Acme');
    expect(linked.initial.rows[1].computedErrors.error).toContain('finite');
    expect(linked.initial.total).toBe(1);
  };
  await check();
  const personal = await owner.mutation(api.databases.saveView, {
    databaseId,
    name: 'Personal',
    type: 'table',
    visibility: 'personal',
    config,
  });
  await check(personal);
  await owner.mutation(api.databases.deleteView, { databaseId, viewId: personal });
  await check(); // The linked config still needs these SQL keys.
  expect((await owner.query(api.databases.get, { databaseId })).views[0].config).toEqual(source.config);
  await t.run(async (ctx) => {
    await ctx.db.patch('databases', databaseId, { computedLeases: [{ propertyId: 'score', expiresAt: 0 }] });
    await syncStoredComputed(ctx, databaseId);
  });
  expect((await owner.query(api.databases.get, { databaseId })).database.storedComputed).toEqual([]);
  await owner.mutation(api.databases.prepareView, { databaseId, request: config });
  await check();
  await owner.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId: ids[1], values: { amount: 3 } }] });
  const updated = await owner.query(api.databaseLinked.open, { docId, databaseId, viewId: source._id, config });
  expect(updated.initial.rows[1].values.score).toBe(6);
  // Dependency ACL is checked before any cache is created, even for viewers' own settings.
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId });
  const guest = await signIn(t, 'Guest');
  await guest.mutation(api.rooms.enter, { code: display });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Private' });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Private' });
  await owner.mutation(api.folders.setAccess, { folderId, members: [] });
  await t.run(async (ctx) => {
    await ctx.db.patch('databases', target, { projectId, folderId });
  });
  await expect(
    guest.mutation(api.databases.prepareView, {
      databaseId,
      request: { sorts: [{ propertyId: 'count', direction: 'asc' }] },
    }),
  ).rejects.toThrow('restricted');
  expect((await owner.query(api.databases.get, { databaseId })).database.storedComputed).toEqual(['score']);
});
