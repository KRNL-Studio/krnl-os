import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import { blocksNode } from './lib/document';
import { commitPreparedDocument } from './prosemirror';

test('JSON archive includes archived rows, live rich pages and comments under the database ACL', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const outsider = await signIn(t, 'Outsider');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Archive' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Leads' });
  const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Acme' }] });
  const rowId = ids[0];
  const pageId = await owner.mutation(api.databases.ensurePage, { databaseId, rowId });
  await t.run(async (ctx) => {
    const doc = (await ctx.db.get('docs', pageId))!;
    const me = (await ctx.db.get('members', doc.createdBy))!;
    await commitPreparedDocument(ctx, me, {
      docId: pageId,
      expectedRevision: doc.revision,
      content: JSON.stringify(
        blocksNode([
          { type: 'heading', props: { level: 2 }, content: 'Quote' },
          { type: 'paragraph', content: 'Quoted ₹20,000' },
        ]).toJSON(),
      ),
    });
  });
  await owner.mutation(api.databasePages.comment, { databaseId, rowId, body: 'Accepted' });
  await owner.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId, values: {}, archived: true }] });
  const archive = await owner.query(api.databaseExport.archivePage, { databaseId });
  expect(archive.database!.properties[0].type).toBe('title');
  expect(archive.views).toHaveLength(1);
  expect(archive.rows[0].archived).toBe(true);
  expect(archive.rows[0].page!.blocks[0]).toMatchObject({ type: 'heading' });
  expect(archive.rows[0].page!.markdown).toContain('₹20,000');
  expect(archive.rows[0].comments[0].body).toBe('Accepted');
  await expect(outsider.query(api.databaseExport.archivePage, { databaseId })).rejects.toThrow();
});
