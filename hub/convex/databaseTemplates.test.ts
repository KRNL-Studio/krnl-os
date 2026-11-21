import { expect, test } from 'vitest';
import postgres from 'postgres';
import { api } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';
import { resolveTemplateValues } from './databaseTemplates';
import { liveDocument, commitPreparedDocument } from './prosemirror';
import { blocksNode, documentMarkdown } from './lib/document';
import { recordUpload } from '../server/engine/runtime';
import { publicOrigin } from '../server/files';

async function fixture() {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Leads',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'date', name: 'Date', type: 'date' },
      { id: 'person', name: 'Person', type: 'person' },
      { id: 'text', name: 'Notes', type: 'text' },
      { id: 'files', name: 'Files', type: 'files' },
    ],
  });
  return { t, owner, workspaceId, databaseId };
}
test('templates copy rich bodies, dynamic defaults and overrides; CRUD and reorder', async () => {
  const { t, owner, databaseId, workspaceId } = await fixture();
  const id = await owner.mutation(api.databaseTemplates.save, {
    databaseId,
    name: 'Inbound',
    values: { title: 'New @today', date: { start: '@now' }, person: ['@me'] },
  });
  const template = (await owner.query(api.databaseTemplates.list, { databaseId }))[0];
  await t.run(async (ctx) => {
    const page = (await ctx.db.get('docs', template.pageId!))!;
    const me = (await ctx.db.get('members', page.createdBy))!;
    const live = await liveDocument(ctx, template.pageId!);
    await commitPreparedDocument(ctx, me, {
      docId: template.pageId!,
      content: JSON.stringify(
        blocksNode([
          { type: 'heading', props: { level: 2 }, content: 'Call notes' },
          { type: 'paragraph', content: [{ type: 'text', text: 'Ask about budget', styles: { bold: true } }] },
        ]).toJSON(),
      ),
      baseVersion: live.version,
      expectedRevision: page.revision,
      reason: 'test template',
    });
  });
  await owner.mutation(api.databaseTemplates.configure, { databaseId, defaultId: id });
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ date: { start: '2026-11-02' } }],
  });
  const row = (await owner.query(api.databases.row, { databaseId, rowId: ids[0] }))!;
  expect(row.values.date).toEqual({ start: '2026-11-02' });
  expect(row.values.title).toMatch(/^New \d{4}-\d{2}-\d{2}$/);
  expect(row.values.person).toEqual([(await owner.query(api.members.list, { workspaceId }))[0].member._id]);
  expect(await t.run(async (ctx) => documentMarkdown((await liveDocument(ctx, row.pageId!)).doc))).toContain(
    '**Ask about budget**',
  );
  const blank = await owner.mutation(api.databases.rowsAdd, { databaseId, template: '', rows: [{}] });
  expect((await owner.query(api.databases.row, { databaseId, rowId: blank.ids[0] }))!.pageId).toBeUndefined();
  const copy = await owner.mutation(api.databaseTemplates.duplicate, { databaseId, templateId: id });
  await owner.mutation(api.databaseTemplates.configure, { databaseId, order: [copy, id] });
  expect((await owner.query(api.databaseTemplates.list, { databaseId }))[0]._id).toBe(copy);
  await owner.mutation(api.databaseTemplates.save, {
    databaseId,
    templateId: copy,
    name: 'Weekly',
    values: { text: 'Brief @today' },
  });
  await expect(owner.mutation(api.databaseTemplates.configure, { databaseId, order: [id, id] })).rejects.toThrow();
  await owner.mutation(api.databaseTemplates.remove, { databaseId, templateId: id });
  expect((await owner.query(api.databases.get, { databaseId })).database.defaultTemplateId).toBeUndefined();
  await expect(owner.query(api.docs.get, { docId: template.pageId! })).rejects.toThrow();
});
test('template paths reject outsiders and foreign IDs', async () => {
  const { t, owner, workspaceId, databaseId } = await fixture();
  const id = await owner.mutation(api.databaseTemplates.save, { databaseId, name: 'Inbound', values: {} });
  const stranger = await signIn(t, 'Stranger');
  const pageId = (await owner.query(api.databaseTemplates.list, { databaseId }))[0].pageId!;
  await expect(stranger.query(api.databaseTemplates.list, { databaseId })).rejects.toThrow();
  for (const [ref, args] of [
    [api.databaseTemplates.save, { name: 'No', values: {} }],
    [api.databaseTemplates.duplicate, { templateId: id }],
    [api.databaseTemplates.remove, { templateId: id }],
    [api.databaseTemplates.configure, { defaultId: id }],
    [api.databases.rowsAdd, { rows: [{}], template: 'Inbound' }],
  ] as const)
    await expect(stranger.mutation(ref, { databaseId, ...args })).rejects.toThrow();
  expect(await stranger.query(api.docs.get, { docId: pageId })).toBeNull();
  const other = await owner.mutation(api.databases.create, { workspaceId, name: 'Other' });
  await expect(
    owner.mutation(api.databaseTemplates.save, { databaseId: other, templateId: id, name: 'Foreign', values: {} }),
  ).rejects.toThrow();
  await expect(owner.mutation(api.databaseTemplates.configure, { databaseId: other, defaultId: id })).rejects.toThrow();
  await expect(owner.mutation(api.knowledge.move, { docId: pageId, parentId: null })).rejects.toThrow();
});
test('dynamic tokens resolve at creation time', () => {
  expect(
    resolveTemplateValues(
      { date: { start: '@today' }, text: 'At @now', person: ['@me'] },
      { _id: 'me', name: 'Owner' } as never,
      Date.parse('2026-10-09T12:30:00Z'),
    ),
  ).toEqual({ date: { start: '2026-10-09' }, text: 'At 2026-10-09T12:30:00.000Z', person: ['me'] });
});
test('template attachments are privately copied and survive template removal', async () => {
  const { t, owner, databaseId, workspaceId } = await fixture();
  const id = await owner.mutation(api.databaseTemplates.save, { databaseId, name: 'With image', values: {} });
  const source = (await owner.query(api.databaseTemplates.list, { databaseId }))[0].pageId!;
  const memberId = (await owner.query(api.members.list, { workspaceId }))[0].member._id;
  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL!, { onnotice: () => {} });
  try {
    await sql`insert into ${sql(t.schema)}.files(id, content, content_type, size) values ('template-image', ${Buffer.from('img')}, 'image/png', 3)`;
    await t.run(async (ctx) => {
      const storageId = (await recordUpload({
        path: 'template-image',
        store: 'postgres',
        key: 'template-image',
        workspaceId,
        owner: memberId,
        size: 3,
        sha256: 'test',
        contentType: 'image/png',
      })) as Id<'_storage'>;
      await ctx.db.insert('docMedia', {
        workspaceId,
        docId: source,
        storageId,
        name: 'Image',
        size: 3,
        contentType: 'image/png',
        createdBy: memberId,
      });
      const me = (await ctx.db.get('members', memberId))!;
      const page = (await ctx.db.get('docs', source))!;
      const live = await liveDocument(ctx, source);
      await commitPreparedDocument(ctx, me, {
        docId: source,
        content: JSON.stringify(
          blocksNode([
            { type: 'image', props: { url: `atlas://file/${storageId}` } },
            // A download link names the file too, and is copied to the copy's file (KOB-406).
            { type: 'image', props: { url: `${publicOrigin()}/api/storage/template-image?storageId=${storageId}&token=old-token` } },
            { type: 'image', props: { url: `/api/storage/template-image?storageId=%${storageId.charCodeAt(0).toString(16)}${storageId.slice(1)}` } },
            { type: 'image', props: { url: `https://example.com/api/storage/template-image?storageId=${storageId}&mode=1#image` } },
            { type: 'image', props: { url: `https://example.com/image?storageId=${storageId}` } },
            { type: 'paragraph', content: `Literal storageId=${storageId}` },
          ]).toJSON(),
        ),
        baseVersion: live.version,
        expectedRevision: page.revision,
        reason: 'template image',
      });
    });
    const sourceMedia = await t.run((ctx) =>
      ctx.db
        .query('docMedia')
        .withIndex('by_docId', (q) => q.eq('docId', source))
        .unique(),
    );
    await owner.mutation(api.databaseTemplates.save, {
      databaseId,
      templateId: id,
      name: 'With image',
      values: { files: [sourceMedia!.storageId] },
    });
    const foreignDatabase = await owner.mutation(api.databases.create, {
      workspaceId,
      name: 'Other',
      properties: [
        { id: 'title', name: 'Name', type: 'title' },
        { id: 'files', name: 'Files', type: 'files' },
      ],
    });
    await expect(
      owner.mutation(api.databaseTemplates.save, {
        databaseId: foreignDatabase,
        name: 'Foreign file',
        values: { files: [sourceMedia!.storageId] },
      }),
    ).rejects.toThrow(/Attach files/);
    const duplicateId = await owner.mutation(api.databaseTemplates.duplicate, { databaseId, templateId: id });
    const duplicate = (await owner.query(api.databaseTemplates.list, { databaseId })).find(
      (t) => t._id === duplicateId,
    )!;
    expect(duplicate.values.files).not.toEqual([sourceMedia!.storageId]);
    const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId, template: 'With image', rows: [{}] });
    const row = (await owner.query(api.databases.row, { databaseId, rowId: ids[0] }))!;
    const pageId = row.pageId! as Id<'docs'>;
    const attachment = await t.run((ctx) =>
      ctx.db
        .query('docMedia')
        .withIndex('by_docId', (q) => q.eq('docId', pageId))
        .unique(),
    );
    expect(attachment!.docId).toBe(row.pageId);
    expect(row.values.files).toEqual([attachment!.storageId]);
    expect(
      (
        await owner.query(api.databases.history, {
          databaseId,
          rowId: row._id as Id<'databaseRows'>,
        })
      ).page,
    ).toMatchObject([{ propertyId: '__created', kind: 'created' }]);
    const copiedPage = await t.run(async (ctx) => documentMarkdown((await liveDocument(ctx, pageId)).doc));
    expect(copiedPage.split(`atlas://file/${attachment!.storageId}`)).toHaveLength(4);
    const external = `https://example.com/api/storage/template-image?storageId=${sourceMedia!.storageId}&mode=1#image`;
    expect(copiedPage).toContain(external);
    expect(copiedPage).not.toContain('old-token');
    expect(copiedPage).toContain('https://example.com/image?storageId=' + sourceMedia!.storageId);
    expect(copiedPage).toContain('Literal storageId=' + sourceMedia!.storageId);
    await owner.mutation(api.databaseTemplates.save, { databaseId, templateId: id, name: 'With image', values: { text: 'Default note' } });
    await owner.mutation(api.databaseTemplates.configure, { databaseId, defaultId: id });
    const result = await owner.mutation(api.databaseRowCopies.duplicate, { databaseId, rowIds: ids });
    const rowCopy = (await owner.query(api.databases.row, { databaseId, rowId: result.ids[0] }))!;
    const copyFiles = await owner.query(api.filesAccess.list, { docId: rowCopy.pageId! as Id<'docs'> });
    expect(copyFiles).toHaveLength(1);
    expect(copyFiles[0].storageId).not.toBe(attachment!.storageId);
    expect(rowCopy.values.files).toEqual([copyFiles[0].storageId]);
    expect(rowCopy.values.text).toBeUndefined();
    const duplicatedPage = await t.run(async (ctx) => documentMarkdown((await liveDocument(ctx, rowCopy.pageId!)).doc));
    expect(duplicatedPage.split(`atlas://file/${copyFiles[0].storageId}`)).toHaveLength(4);
    expect(duplicatedPage).toContain(external);
    await owner.mutation(api.databaseTemplates.remove, { databaseId, templateId: id });
    expect(await owner.query(api.docs.get, { docId: pageId })).toBeTruthy();
    expect((await sql`select count(*)::int as count from ${sql(t.schema)}.files`)[0].count).toBe(4);
  } finally {
    await sql.end();
  }
});
test('viewers cannot write templates or their bodies; current private folders govern every template path', async () => {
  const { t, owner, workspaceId, databaseId } = await fixture();
  const viewer = await signIn(t, 'Viewer');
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
  const templateId = await owner.mutation(api.databaseTemplates.save, {
    databaseId,
    name: 'Private preset',
    values: {},
  });
  const template = (await viewer.query(api.databaseTemplates.list, { databaseId }))[0];
  for (const [ref, args] of [
    [api.databaseTemplates.save, { templateId, name: 'Denied', values: {} }],
    [api.databaseTemplates.configure, { defaultId: templateId }],
    [api.databaseTemplates.duplicate, { templateId }],
    [api.databaseTemplates.remove, { templateId }],
  ] as const)
    await expect(viewer.mutation(ref, { databaseId, ...args })).rejects.toThrow();
  await expect(viewer.mutation(api.docs.update, { docId: template.pageId!, title: 'Denied' })).rejects.toThrow();
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Private' });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Hidden' });
  await owner.mutation(api.folders.setAccess, { folderId, members: [] });
  await t.run((ctx) => ctx.db.patch('databases', databaseId, { projectId, folderId }));
  await expect(viewer.query(api.databaseTemplates.list, { databaseId })).rejects.toThrow();
  expect(await viewer.query(api.docs.get, { docId: template.pageId! })).toBeNull();
  await expect(viewer.query(api.prosemirror.getSnapshot, { id: template.pageId! })).rejects.toThrow();
});
test('schema changes drop presets the new schema rejects, so rows still create and import', async () => {
  const { owner, databaseId } = await fixture();
  await owner.mutation(api.databaseTemplates.save, {
    databaseId,
    name: 'Inbound',
    values: { text: 'Kept note', date: { start: '2026-11-02' }, title: 'Preset' },
  });
  const templateId = (await owner.query(api.databaseTemplates.list, { databaseId }))[0]._id;
  await owner.mutation(api.databaseTemplates.configure, { databaseId, defaultId: templateId });
  await owner.mutation(api.databases.convertProperty, {
    databaseId,
    property: { id: 'text', name: 'Notes', type: 'number' },
    batchId: 'convert-notes',
  });
  const database = (await owner.query(api.databases.get, { databaseId })).database;
  await owner.mutation(api.databases.properties, {
    databaseId,
    properties: database.properties.filter((p: { id: string }) => p.id !== 'date'),
  });
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Imported' }, { title: 'Second' }],
  });
  expect(ids).toHaveLength(2);
  const templates = await owner.query(api.databaseTemplates.list, { databaseId });
  expect(templates[0].values).toEqual({ title: 'Preset' });
});
test('email addresses that contain a token are literal text, while standalone tokens still expand', () => {
  const me = { name: 'Rohit', _id: 'member-1' } as never;
  const now = Date.UTC(2026, 9, 10, 9, 0, 0);
  expect(resolveTemplateValues({ email: 'sales@meta.com', other: 'rohit@me.com' }, me, now)).toEqual({
    email: 'sales@meta.com',
    other: 'rohit@me.com',
  });
  expect(resolveTemplateValues({ text: 'Owner @me, due @today' }, me, now)).toEqual({
    text: 'Owner Rohit, due 2026-10-10',
  });
});
