import { expect, test } from 'vitest';
import { api } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';

test('archiving a page takes its open subpages with it, and restoring brings back exactly those', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Pages' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Handbook' });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Policies' });
  const create = (title: string, parentId?: Id<'docs'>) =>
    owner.mutation(api.docs.create, { workspaceId, projectId, title, ...(parentId ? { parentId } : { folderId }) });
  const parent = await create('Parent');
  const child = await create('Child', parent);
  const grandchild = await create('Grandchild', child);
  const alone = await create('Archived alone', parent);
  await owner.mutation(api.docs.update, { docId: alone, archived: true });
  const get = async (docId: Id<'docs'>) => (await owner.query(api.docs.get, { docId }))!.doc;
  const open = async () =>
    (await owner.query(api.docs.list, { workspaceId, projectId }))!.docs.map((doc) => doc.title).sort();

  await owner.mutation(api.docs.update, { docId: parent, archived: true });
  // No subpage is left in the list under a page nobody can see.
  expect(await open()).toEqual([]);
  expect((await get(child)).archived).toBe(true);
  expect((await get(grandchild)).archived).toBe(true);
  expect((await get(alone)).archivedWith).toBeUndefined();

  await owner.mutation(api.docs.update, { docId: parent, archived: false });
  expect(await open()).toEqual(['Child', 'Grandchild', 'Parent']);
  expect((await get(alone)).archived).toBe(true);
  expect((await get(child)).archivedWith).toBeUndefined();

  // A subpage restored on its own while its page stays archived moves to the top, in the page's folder.
  await owner.mutation(api.docs.update, { docId: parent, archived: true });
  await owner.mutation(api.docs.update, { docId: child, archived: false });
  const restored = await get(child);
  expect(restored).toMatchObject({ archived: false, folderId });
  expect(restored.parentId).toBeUndefined();
  expect(await open()).toEqual(['Child', 'Grandchild']);
  expect((await get(grandchild)).parentId).toBe(child);
});
