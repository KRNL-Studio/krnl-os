import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { setup, signIn } from '../tests/setup';

test('personal views remain creator-only on every list/open/export/embed path; viewers can own views', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const viewer = await signIn(t, 'Viewer');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Views' });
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
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Pipeline' });
  const personal = await viewer.mutation(api.databases.saveView, {
    databaseId,
    name: 'My leads',
    type: 'table',
    visibility: 'personal',
    config: { filters: { propertyId: 'title', op: 'contains', value: 'Acme' } },
  });
  const args = { databaseId, viewId: personal, name: 'Changed', type: 'table' as const, config: {} };
  await expect(owner.mutation(api.databases.saveView, args)).rejects.toThrow('No such view');
  await expect(owner.mutation(api.databases.deleteView, { databaseId, viewId: personal })).rejects.toThrow(
    'No such view',
  );
  await viewer.mutation(api.databases.saveView, args);
  for (const ref of [api.databases.get, api.databases.open, api.databaseExport.archivePage]) {
    expect((await viewer.query(ref, { databaseId })).views!.some((v: any) => v._id === personal)).toBe(true);
    expect((await owner.query(ref, { databaseId })).views!.some((v: any) => v._id === personal)).toBe(false);
  }
  const picker = await owner.query(api.databaseLinked.picker, { workspaceId });
  expect(picker[0].views!.some((v) => v._id === personal)).toBe(false);
  const shared = (await viewer.query(api.databases.get, { databaseId })).views[0];
  await expect(viewer.mutation(api.databases.saveView, { ...args, viewId: shared._id })).rejects.toThrow();
  await expect(viewer.mutation(api.databases.saveView, { ...args, visibility: 'shared' })).rejects.toThrow();
  await expect(owner.mutation(api.databases.deleteView, { databaseId, viewId: shared._id })).rejects.toThrow(
    'Keep at least one shared view',
  );
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Dashboard' });
  await t.finishAllScheduledFunctions(() => {});
  expect(await owner.query(api.databaseLinked.open, { docId, databaseId, viewId: personal, config: {} })).toEqual({
    status: 'no_access',
  });
  const ownPersonal = await owner.mutation(api.databases.saveView, {
    databaseId,
    name: 'Owner private',
    type: 'timeline',
    visibility: 'personal',
    config: {},
  });
  const copy = await owner.mutation(api.databases.saveView, {
    databaseId,
    name: 'Shared copy',
    type: 'timeline',
    visibility: 'shared',
    config: {},
  });
  expect((await viewer.query(api.databases.get, { databaseId })).views!.some((v: any) => v._id === copy)).toBe(true);
  expect((await viewer.query(api.databases.get, { databaseId })).views!.some((v: any) => v._id === ownPersonal)).toBe(
    false,
  );
  const first = await owner.action(internal.docsNode.readDocument, { docId });
  await owner.action(internal.docsNode.writeDocument, {
    docId,
    expectedRevision: first.revision,
    blocks: [{ type: 'databaseView', props: { databaseId, viewId: ownPersonal, config: '{}' } }],
  });
  expect(await viewer.query(api.databaseLinked.open, { docId, databaseId, viewId: ownPersonal, config: {} })).toEqual({
    status: 'no_access',
  });
  await viewer.mutation(api.databases.deleteView, { databaseId, viewId: personal });
  expect((await viewer.query(api.databases.get, { databaseId })).views).toHaveLength(2);
});
