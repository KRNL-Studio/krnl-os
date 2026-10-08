import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import type { Id } from './_generated/dataModel';

test('row pages grant comments separately from edits and preserve title/archival history through docs APIs', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const commenter = await signIn(t, 'Commenter');
  const viewer = await signIn(t, 'Viewer');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Pages' });
  await t.run(async (ctx) => {
    for (const [name, docs] of [['Commenter', 'comment'], ['Viewer', 'view']] as const) {
      const user = await ctx.db.query('users').withIndex('by_tokenIdentifier', (q) => q.eq('tokenIdentifier', `test|${name}`)).unique();
      const memberId = await ctx.db.insert('members', { workspaceId, userId: user!._id, name, kind: 'human', role: 'member' });
      await ctx.db.insert('grants', { workspaceId, memberId, perms: { docs, chat: 'none', issues: 'none', boards: 'none', agents: 'none' } });
    }
  });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Leads' });
  const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Acme' }] });
  const rowId = ids[0];
  const pageId = await viewer.mutation(api.databases.ensurePage, { databaseId, rowId });
  expect((await viewer.query(api.docs.get, { docId: pageId }))!.canEdit).toBe(false);
  await expect(viewer.mutation(api.databasePages.comment, { databaseId, rowId, body: 'No' })).rejects.toThrow();
  const commentId = await commenter.mutation(api.databasePages.comment, { databaseId, rowId, body: 'Quoted ₹20,000' });
  expect((await viewer.query(api.databasePages.comments, { databaseId, rowId })).page[0].body).toBe('Quoted ₹20,000');
  await expect(viewer.mutation(api.databasePages.removeComment, { commentId })).rejects.toThrow();
  await commenter.mutation(api.databasePages.removeComment, { commentId });
  await expect(commenter.mutation(api.docs.update, { docId: pageId, title: 'Denied' })).rejects.toThrow();
  await expect(owner.mutation(api.knowledge.move, { docId: pageId, parentId: null })).rejects.toThrow('database');
  await owner.mutation(api.docs.update, { docId: pageId, title: 'Acme Ltd' });
  expect((await owner.query(api.databases.row, { databaseId, rowId }))!.values.title).toBe('Acme Ltd');
  const archive = await owner.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId, values: {}, archived: true }] });
  await owner.mutation(api.databases.undo, { databaseId, batchId: archive.batchId, undoId: 'restore-archive' });
  expect((await owner.query(api.docs.get, { docId: pageId }))!.doc.archived).toBe(false);
  expect(await owner.query(api.prosemirror.getSnapshot, { id: pageId })).toBeTruthy();
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Private' });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Restricted' });
  const privateDb = await owner.mutation(api.databases.create, { workspaceId, projectId, folderId, name: 'Private leads' });
  const privateRows = await owner.mutation(api.databases.rowsAdd, { databaseId: privateDb, rows: [{ title: 'Private' }] });
  const privatePage = await owner.mutation(api.databases.ensurePage, { databaseId: privateDb, rowId: privateRows.ids[0] });
  await owner.mutation(api.folders.setAccess, { folderId, members: [] });
  expect(await viewer.query(api.docs.get, { docId: privatePage })).toBeNull();
  await expect(viewer.query(api.prosemirror.getSnapshot, { id: privatePage })).rejects.toThrow();
  await expect(commenter.mutation(api.databasePages.comment, { databaseId: privateDb, rowId: privateRows.ids[0], body: 'Denied' })).rejects.toThrow();
  const other = await owner.mutation(api.databases.create, { workspaceId, name: 'Other' });
  await expect(owner.query(api.databasePages.comments, { databaseId: other, rowId })).rejects.toThrow();
  await expect(owner.mutation(api.databasePages.removeComment, { commentId: ids[0] as unknown as Id<'databaseComments'> })).rejects.toThrow();
});
